export const DEFAULT_PENDING_SWITCH_TIMEOUT_MS = 250;

export const DEFAULT_CONFIG = Object.freeze({
    memoryScope: 'window',
    defaultMode: 'keep',
    inheritTransientParent: true,
    focusSettleDelayMs: 80,
    appRules: Object.freeze({}),
    debugLogging: false,
    pendingSwitchTimeoutMs: DEFAULT_PENDING_SWITCH_TIMEOUT_MS,
});

function isToggleableMode(mode) {
    return mode === 'ascii' || mode === 'chinese';
}

function normalizeEngineMode(mode) {
    if (mode === 'ascii' || mode === 'chinese' || mode === 'disabled')
        return mode;
    return null;
}

/**
 * Normalizes an application identifier / wm_class into a canonical lookup key.
 *
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
export function normalizeAppKey(raw) {
    if (typeof raw !== 'string')
        return null;
    const normalized = raw.trim().toLowerCase().replace(/\.desktop$/, '');
    return normalized.length > 0 ? normalized : null;
}

function normalizeAppRules(rawRules) {
    const normalized = Object.create(null);
    if (!rawRules || typeof rawRules !== 'object')
        return normalized;

    for (const [rawKey, rawValue] of Object.entries(rawRules)) {
        const key = normalizeAppKey(rawKey);
        if (key && isToggleableMode(rawValue))
            normalized[key] = rawValue;
    }
    return normalized;
}

function normalizeConfig(config = {}) {
    const rawDelay = Number(config?.focusSettleDelayMs);
    const focusSettleDelayMs = Number.isFinite(rawDelay)
        ? Math.min(500, Math.max(0, Math.round(rawDelay)))
        : DEFAULT_CONFIG.focusSettleDelayMs;

    const rawSwitchTimeout = Number(config?.pendingSwitchTimeoutMs);
    const pendingSwitchTimeoutMs = Number.isFinite(rawSwitchTimeout) && rawSwitchTimeout > 0
        ? Math.round(rawSwitchTimeout)
        : DEFAULT_PENDING_SWITCH_TIMEOUT_MS;

    return {
        memoryScope: config?.memoryScope === 'app' ? 'app' : 'window',
        defaultMode: isToggleableMode(config?.defaultMode) ? config.defaultMode : 'keep',
        inheritTransientParent: config?.inheritTransientParent !== undefined
            ? Boolean(config.inheritTransientParent)
            : DEFAULT_CONFIG.inheritTransientParent,
        focusSettleDelayMs,
        appRules: normalizeAppRules(config?.appRules),
        debugLogging: Boolean(config?.debugLogging),
        pendingSwitchTimeoutMs,
    };
}

function normalizeWindowInfo(winInfo) {
    if (!winInfo || winInfo.id === null || winInfo.id === undefined)
        return null;

    return {
        id: winInfo.id,
        appKey: normalizeAppKey(winInfo.appKey),
        transientParentId: winInfo.transientParentId ?? null,
    };
}

/**
 * Pure state machine managing per-window / per-app ibus-rime Chinese/English modes.
 */
export class RimeWindowStateController {
    /**
     * @param {object} adapter
     * @param {() => (boolean | void)} adapter.activateToggle
     * @param {(delayMs: number, callback: () => void) => number} adapter.scheduleTimeout
     * @param {(timerId: number) => void} adapter.cancelTimeout
     * @param {() => number} adapter.getNowMs
     * @param {(message: string) => void} [adapter.logDebug]
     * @param {object} [config]
     */
    constructor(adapter, config = {}) {
        this._adapter = adapter;
        this._config = normalizeConfig(config);

        this._windowModes = new Map();
        this._appModes = new Map();

        this._currentMode = null;
        this._isRimeActive = false;
        this._activeWindow = null;
        this._focusGeneration = 0;
        this._pendingSwitch = null;
        this._pendingApplyTimerId = null;
        this._suspended = false;
        this._destroyed = false;
    }

    get currentMode() {
        return this._currentMode;
    }

    get isRimeActive() {
        return this._isRimeActive;
    }

    get activeWindow() {
        return this._activeWindow;
    }

    get focusGeneration() {
        return this._focusGeneration;
    }

    get pendingSwitch() {
        return this._pendingSwitch;
    }

    get suspended() {
        return this._suspended;
    }

    get hasPendingApply() {
        return this._pendingApplyTimerId !== null;
    }

    get config() {
        return this._config;
    }

    getWindowMode(windowId) {
        return this._windowModes.get(windowId) ?? null;
    }

    getAppMode(appKey) {
        const key = normalizeAppKey(appKey);
        return key ? (this._appModes.get(key) ?? null) : null;
    }

    resolveDesiredMode(winInfo) {
        return this._resolveDesiredMode(normalizeWindowInfo(winInfo));
    }

    updateConfig(config) {
        if (this._destroyed)
            return;

        this._config = normalizeConfig(config);
        this._logDebug(
            `Config updated: scope=${this._config.memoryScope}, default=${this._config.defaultMode}, ` +
            `inheritParent=${this._config.inheritTransientParent}, delay=${this._config.focusSettleDelayMs}ms`
        );
    }

    onFocusWindowChanged(winInfo) {
        if (this._destroyed)
            return;

        this._clearPendingApplyTimer();
        this._focusGeneration += 1;
        this._activeWindow = normalizeWindowInfo(winInfo);

        this._logDebug(
            `Focus changed (gen=${this._focusGeneration}): ` +
            `win=${this._activeWindow?.id ?? 'none'} app=${this._activeWindow?.appKey ?? 'none'} ` +
            `parent=${this._activeWindow?.transientParentId ?? 'none'}`
        );

        if (!this._activeWindow || this._suspended || !this._isRimeActive)
            return;

        this._scheduleFocusSettle('focus-settle');
    }

    onIBusFocusIn() {
        if (this._destroyed || this._suspended || !this._isRimeActive || !this._activeWindow)
            return;

        if (this._pendingApplyTimerId !== null) {
            this._clearPendingApplyTimer();
            this._reconcileActiveWindow('ibus-focus-in-settled');
            return;
        }

        if (this._isPendingSwitchActive())
            return;

        this._reconcileActiveWindow('ibus-focus-in');
    }

    onPropertiesRegistered(mode) {
        if (this._destroyed)
            return;

        const nextMode = normalizeEngineMode(mode);
        this._currentMode = nextMode;

        if (!isToggleableMode(nextMode)) {
            this._pendingSwitch = null;
            this._logDebug(`Properties registered: ${nextMode}; cleared pendingSwitch`);
            return;
        }

        this._logDebug(`Properties registered: '${nextMode}'`);

        if (this._isPendingSwitchActive()) {
            const pending = this._pendingSwitch;
            if (nextMode === pending.targetMode) {
                this._pendingSwitch = null;
                this._logDebug(`Pending switch confirmed via properties-registered: '${nextMode}'`);
                if (this._activeWindow && this._activeWindow.id === pending.windowId) {
                    this._saveModeForWindow(this._activeWindow, nextMode);
                } else if (
                    !this._suspended &&
                    this._pendingApplyTimerId === null &&
                    this._activeWindow &&
                    this._isRimeActive
                ) {
                    this._reconcileActiveWindow('properties-registered-echo');
                }
            }
            return;
        }

        if (!this._suspended && this._pendingApplyTimerId === null && this._activeWindow && this._isRimeActive)
            this._reconcileActiveWindow('properties-registered');
    }

    onPropertyUpdated(mode) {
        if (this._destroyed)
            return;

        const prevMode = this._currentMode;
        const nextMode = normalizeEngineMode(mode);
        this._currentMode = nextMode;

        if (!isToggleableMode(nextMode)) {
            this._pendingSwitch = null;
            this._logDebug(`Property updated: ${nextMode}; cleared pendingSwitch`);
            return;
        }

        if (this._isPendingSwitchActive()) {
            const pending = this._pendingSwitch;
            if (nextMode === pending.targetMode) {
                this._pendingSwitch = null;
                this._logDebug(`Pending switch confirmed: '${nextMode}'`);
                if (this._activeWindow && this._activeWindow.id === pending.windowId) {
                    this._saveModeForWindow(this._activeWindow, nextMode);
                } else if (
                    !this._suspended &&
                    this._pendingApplyTimerId === null &&
                    this._activeWindow &&
                    this._isRimeActive
                ) {
                    this._reconcileActiveWindow('pending-switch-echo');
                }
            } else {
                this._logDebug(
                    `Ignored stale property update '${nextMode}' while waiting for '${pending.targetMode}'`
                );
            }
            return;
        }

        if (this._suspended || this._pendingApplyTimerId !== null || !this._activeWindow || !this._isRimeActive) {
            this._logDebug(
                `Property updated to '${nextMode}' (not recorded: suspended=${this._suspended}, ` +
                `pendingApply=${this._pendingApplyTimerId !== null}, win=${this._activeWindow?.id ?? 'none'}, ` +
                `rime=${this._isRimeActive})`
            );
            return;
        }

        if (!isToggleableMode(prevMode)) {
            // Transition from unknown/disabled -> active mode; reconcile rather than clobbering saved state.
            this._reconcileActiveWindow('mode-initialized');
            return;
        }

        if (nextMode !== prevMode || this._resolveDesiredMode(this._activeWindow) === null) {
            this._saveModeForWindow(this._activeWindow, nextMode);
            this._logDebug(`Recorded manual mode '${nextMode}' for window ${this._activeWindow.id}`);
        }
    }

    onInputSourceChanged(isRime, initialMode = null) {
        if (this._destroyed)
            return;

        const active = Boolean(isRime);
        const wasRimeActive = this._isRimeActive;
        this._isRimeActive = active;

        if (!active) {
            this._clearPendingApplyTimer();
            this._pendingSwitch = null;
            this._currentMode = null;
            this._logDebug('Input source changed: non-rime');
            return;
        }

        const parsedInitialMode = initialMode !== undefined ? normalizeEngineMode(initialMode) : null;

        if (wasRimeActive) {
            if (isToggleableMode(parsedInitialMode) && !isToggleableMode(this._currentMode)) {
                this._currentMode = parsedInitialMode;
                if (!this._suspended && this._pendingApplyTimerId === null && this._activeWindow)
                    this._reconcileActiveWindow('input-source-mode-ready');
            }
            return;
        }

        this._pendingSwitch = null;
        this._currentMode = parsedInitialMode;
        this._logDebug(`Input source changed: rime (initialMode=${this._currentMode})`);

        if (!this._suspended && this._activeWindow) {
            this._clearPendingApplyTimer();
            this._focusGeneration += 1;
            this._scheduleFocusSettle('input-source-rime');
        }
    }

    onSuspendedChanged(suspended, focusedWinInfo = undefined) {
        if (this._destroyed)
            return;

        const nextSuspended = Boolean(suspended);
        if (nextSuspended === this._suspended)
            return;

        this._suspended = nextSuspended;
        this._logDebug(`Suspended changed: ${nextSuspended}`);

        if (nextSuspended) {
            this._clearPendingApplyTimer();
            return;
        }

        if (focusedWinInfo !== undefined) {
            this.onFocusWindowChanged(focusedWinInfo);
        } else if (this._activeWindow && this._isRimeActive) {
            this._clearPendingApplyTimer();
            this._focusGeneration += 1;
            this._scheduleFocusSettle('resume');
        }
    }

    onWindowClosed(windowId) {
        if (this._destroyed)
            return;

        this._windowModes.delete(windowId);
        if (this._activeWindow && this._activeWindow.id === windowId) {
            this._clearPendingApplyTimer();
            this._activeWindow = null;
        }
        this._logDebug(`Window closed: ${windowId}`);
    }

    destroy() {
        if (this._destroyed)
            return;

        this._destroyed = true;
        this._clearPendingApplyTimer();
        this._pendingSwitch = null;
        this._activeWindow = null;
        this._windowModes.clear();
        this._appModes.clear();
    }

    _scheduleFocusSettle(reason) {
        const generation = this._focusGeneration;
        this._pendingApplyTimerId = this._adapter.scheduleTimeout(
            this._config.focusSettleDelayMs,
            () => {
                this._pendingApplyTimerId = null;
                if (this._destroyed || this._focusGeneration !== generation)
                    return;
                this._reconcileActiveWindow(reason);
            }
        );
    }

    _clearPendingApplyTimer() {
        if (this._pendingApplyTimerId !== null) {
            const timerId = this._pendingApplyTimerId;
            this._pendingApplyTimerId = null;
            this._adapter.cancelTimeout(timerId);
        }
    }

    _isPendingSwitchActive() {
        if (!this._pendingSwitch)
            return false;

        if (this._adapter.getNowMs() >= this._pendingSwitch.expiresAtMs) {
            this._logDebug(`Pending switch to '${this._pendingSwitch.targetMode}' expired`);
            this._pendingSwitch = null;
            return false;
        }

        return true;
    }

    _resolveDesiredMode(winInfo) {
        if (!winInfo)
            return null;

        if (this._config.memoryScope === 'app') {
            if (winInfo.appKey && this._appModes.has(winInfo.appKey))
                return this._appModes.get(winInfo.appKey);
            if (!winInfo.appKey && this._windowModes.has(winInfo.id))
                return this._windowModes.get(winInfo.id);
        } else if (this._windowModes.has(winInfo.id)) {
            return this._windowModes.get(winInfo.id);
        }

        if (
            this._config.inheritTransientParent &&
            winInfo.transientParentId !== null &&
            winInfo.transientParentId !== undefined &&
            this._windowModes.has(winInfo.transientParentId)
        ) {
            return this._windowModes.get(winInfo.transientParentId);
        }

        if (winInfo.appKey && Object.prototype.hasOwnProperty.call(this._config.appRules, winInfo.appKey))
            return this._config.appRules[winInfo.appKey];

        if (isToggleableMode(this._config.defaultMode))
            return this._config.defaultMode;

        return null;
    }

    _saveModeForWindow(winInfo, mode) {
        if (!winInfo || !isToggleableMode(mode))
            return;

        this._windowModes.set(winInfo.id, mode);
        if (winInfo.appKey)
            this._appModes.set(winInfo.appKey, mode);
    }

    _reconcileActiveWindow(reason) {
        if (this._destroyed || this._suspended || !this._isRimeActive || !this._activeWindow)
            return false;

        if (!isToggleableMode(this._currentMode)) {
            this._logDebug(`Skip reconcile (${reason}): currentMode=${this._currentMode}`);
            return false;
        }

        const activePending = this._isPendingSwitchActive() ? this._pendingSwitch : null;
        const desiredMode = this._resolveDesiredMode(this._activeWindow);

        if (desiredMode === null) {
            if (activePending) {
                this._logDebug(`Defer keep-record (${reason}): switch to '${activePending.targetMode}' pending`);
                return false;
            }
            this._saveModeForWindow(this._activeWindow, this._currentMode);
            this._logDebug(`Keep mode '${this._currentMode}' for window ${this._activeWindow.id} (${reason})`);
            return false;
        }

        if (this._currentMode === desiredMode) {
            if (activePending && activePending.targetMode !== desiredMode) {
                this._logDebug(`Waiting on opposite pending switch to '${activePending.targetMode}' (${reason})`);
                return false;
            }
            this._saveModeForWindow(this._activeWindow, desiredMode);
            this._logDebug(`Mode already '${desiredMode}' for window ${this._activeWindow.id} (${reason})`);
            return false;
        }

        if (activePending) {
            this._logDebug(
                `Skip toggle to '${desiredMode}' (${reason}): pending switch to '${activePending.targetMode}' in flight`
            );
            return false;
        }

        this._logDebug(
            `Toggling InputMode '${this._currentMode}' -> '${desiredMode}' for window ${this._activeWindow.id} (${reason})`
        );
        const sent = this._adapter.activateToggle();
        if (sent === false) {
            this._logDebug(`activateToggle() declined (${reason}); not arming pendingSwitch`);
            return false;
        }

        this._pendingSwitch = {
            targetMode: desiredMode,
            windowId: this._activeWindow.id,
            expiresAtMs: this._adapter.getNowMs() + this._config.pendingSwitchTimeoutMs,
        };
        return true;
    }

    _logDebug(message) {
        if (this._config.debugLogging && typeof this._adapter?.logDebug === 'function')
            this._adapter.logDebug(message);
    }
}
