import GLib from 'gi://GLib';
import IBus from 'gi://IBus';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {
    getInputSourceManager,
    INPUT_SOURCE_TYPE_IBUS,
} from 'resource:///org/gnome/shell/ui/status/keyboard.js';
import {getIBusManager} from 'resource:///org/gnome/shell/misc/ibusManager.js';

import {
    INPUT_MODE_KEY,
    parseRimeMode,
    readRimeModeFromPropList,
} from './rimeProperty.js';
import {
    normalizeAppKey,
    RimeWindowStateController,
} from './stateController.js';

const RIME_ENGINE_ID = 'rime';

const TRACKED_WINDOW_TYPES = new Set([
    Meta.WindowType.NORMAL,
    Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG,
    Meta.WindowType.UTILITY,
]);

export default class RimeWindowStateExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._logger = this.getLogger();
        this._windowTracker = Shell.WindowTracker.get_default();
        this._inputSourceManager = getInputSourceManager();
        this._ibusManager = getIBusManager();

        this._signals = [];
        this._windowSignals = new Map();
        this._modalRecheckIdleId = null;
        this._overviewShowing = Main.overview.visible;
        this._debugLogging = false;

        const initialConfig = this._readConfig();
        this._controller = new RimeWindowStateController({
            activateToggle: () => this._activateRimeToggle(),
            scheduleTimeout: (delayMs, callback) => {
                const ms = Math.max(0, Math.round(delayMs));
                return GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                    callback();
                    return GLib.SOURCE_REMOVE;
                });
            },
            cancelTimeout: timerId => {
                if (timerId !== null && timerId !== undefined)
                    GLib.Source.remove(timerId);
            },
            getNowMs: () => Math.floor(GLib.get_monotonic_time() / 1000),
            logDebug: message => this._logDebug(message),
        }, initialConfig);

        this._connect(this._settings, 'changed', () => {
            this._controller?.updateConfig(this._readConfig());
        });

        this._connect(global.display, 'notify::focus-window', () => {
            this._onFocusWindowChanged();
        });

        this._connect(Main.overview, 'showing', () => {
            this._overviewShowing = true;
            this._syncSuspended();
        });

        this._connect(Main.overview, 'hidden', () => {
            this._overviewShowing = false;
            this._syncSuspended();
        });

        this._connect(Main.sessionMode, 'updated', () => {
            this._syncSuspended();
        });

        this._connect(global.stage, 'notify::key-focus', () => {
            this._onStageKeyFocusChanged();
        });

        this._connect(this._inputSourceManager, 'current-source-changed', (_mgr, oldSource) => {
            this._onInputSourceChanged(oldSource);
        });

        this._connect(this._ibusManager, 'properties-registered', (_mgr, engineName, propList) => {
            this._onIBusPropertiesRegistered(engineName, propList);
        });

        this._connect(this._ibusManager, 'property-updated', (_mgr, engineName, prop) => {
            this._onIBusPropertyUpdated(engineName, prop);
        });

        this._connect(this._ibusManager, 'focus-in', () => {
            if (this._isCurrentSourceRime())
                this._controller?.onIBusFocusIn();
        });

        this._connect(this._ibusManager, 'ready', (_mgr, ready) => {
            if (!ready) {
                this._controller?.onPropertyUpdated(null);
                return;
            }
            if (!this._isCurrentSourceRime())
                return;
            if (this._controller && this._controller.currentMode === null) {
                const mode = this._readCurrentRimeMode();
                if (mode !== null)
                    this._controller.onPropertiesRegistered(mode);
            }
        });

        // Seed initial suspended, input-source, and focused-window state.
        this._controller.onSuspendedChanged(this._isSuspended());

        const isRime = this._isCurrentSourceRime();
        const initialMode = isRime ? this._readCurrentRimeMode() : null;
        this._controller.onInputSourceChanged(isRime, initialMode);

        const focusedWin = global.display.get_focus_window();
        this._controller.onFocusWindowChanged(this._extractWindowInfo(focusedWin));
    }

    disable() {
        if (this._modalRecheckIdleId !== null) {
            GLib.Source.remove(this._modalRecheckIdleId);
            this._modalRecheckIdleId = null;
        }

        if (this._signals) {
            for (const {obj, id} of this._signals)
                obj.disconnect(id);
            this._signals.length = 0;
            this._signals = null;
        }

        if (this._windowSignals) {
            for (const {window, signalId} of this._windowSignals.values())
                window.disconnect(signalId);
            this._windowSignals.clear();
            this._windowSignals = null;
        }

        this._controller?.destroy();
        this._controller = null;

        this._settings = null;
        this._logger = null;
        this._windowTracker = null;
        this._inputSourceManager = null;
        this._ibusManager = null;
        this._overviewShowing = false;
        this._debugLogging = false;
    }

    _connect(obj, signal, callback) {
        const id = obj.connect(signal, callback);
        this._signals.push({obj, id});
    }

    _readConfig() {
        const debugLogging = this._settings.get_boolean('debug-logging');
        this._debugLogging = debugLogging;

        const rawRules = this._settings.get_value('app-default-rules').deepUnpack();
        return {
            memoryScope: this._settings.get_string('memory-scope'),
            defaultMode: this._settings.get_string('default-mode'),
            inheritTransientParent: this._settings.get_boolean('inherit-transient-parent'),
            focusSettleDelayMs: this._settings.get_int('focus-settle-delay-ms'),
            appRules: rawRules,
            debugLogging,
        };
    }

    _logDebug(message) {
        if (this._debugLogging)
            this._logger?.log(message);
    }

    _isCurrentSourceRime() {
        const source = this._inputSourceManager?.currentSource;
        return Boolean(
            source &&
            source.type === INPUT_SOURCE_TYPE_IBUS &&
            source.id === RIME_ENGINE_ID
        );
    }

    _readCurrentRimeMode() {
        if (!this._isCurrentSourceRime())
            return null;
        return readRimeModeFromPropList(this._inputSourceManager.currentSource?.properties);
    }

    _activateRimeToggle() {
        if (!this._ibusManager?._ready || !this._ibusManager._panelService) {
            this._logDebug('Cannot activate InputMode: IBusManager not ready or missing _panelService');
            return false;
        }

        this._ibusManager.activateProperty(INPUT_MODE_KEY, IBus.PropState.CHECKED);
        return true;
    }

    _isSuspended() {
        return Boolean(
            Main.overview.visible ||
            this._overviewShowing ||
            Main.sessionMode.isLocked ||
            Main.modalCount > 0
        );
    }

    _syncSuspended() {
        if (!this._controller)
            return false;

        const suspended = this._isSuspended();
        if (suspended === this._controller.suspended)
            return false;

        if (suspended) {
            this._controller.onSuspendedChanged(true);
            return false;
        }

        const winInfo = this._extractWindowInfo(global.display.get_focus_window());
        this._controller.onSuspendedChanged(false, winInfo);
        return true;
    }

    _scheduleModalRecheck() {
        if (this._modalRecheckIdleId !== null)
            return;

        this._modalRecheckIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._modalRecheckIdleId = null;
            this._syncSuspended();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onStageKeyFocusChanged() {
        this._syncSuspended();
        if (Main.modalCount > 0)
            this._scheduleModalRecheck();
    }

    _onFocusWindowChanged() {
        const resumedWithFocus = this._syncSuspended();
        if (Main.modalCount > 0)
            this._scheduleModalRecheck();

        if (resumedWithFocus)
            return;

        const win = global.display.get_focus_window();
        this._controller?.onFocusWindowChanged(this._extractWindowInfo(win));
    }

    _onInputSourceChanged(oldSource) {
        if (!this._controller)
            return;

        const isRime = this._isCurrentSourceRime();

        // InputSourceManager emits 'current-source-changed' with oldSource === null
        // on property registration/update for the active source.
        if (oldSource === null && isRime === this._controller.isRimeActive) {
            if (isRime && this._controller.currentMode === null) {
                const mode = this._readCurrentRimeMode();
                if (mode !== null)
                    this._controller.onPropertiesRegistered(mode);
            }
            return;
        }

        // Do not read cached source.properties when switching into rime:
        // ibus-rime destroys its session on disable() and will emit fresh
        // properties-registered once the new session initializes.
        this._controller.onInputSourceChanged(isRime, null);
    }

    _onIBusPropertiesRegistered(engineName, propList) {
        if (engineName !== RIME_ENGINE_ID || !this._isCurrentSourceRime())
            return;

        const mode = readRimeModeFromPropList(propList);
        this._controller?.onPropertiesRegistered(mode);
    }

    _onIBusPropertyUpdated(engineName, prop) {
        if (engineName !== RIME_ENGINE_ID || !this._isCurrentSourceRime())
            return;

        if (prop?.get_key?.() !== INPUT_MODE_KEY)
            return;

        const mode = parseRimeMode(prop);
        this._controller?.onPropertyUpdated(mode);
    }

    _extractWindowInfo(win) {
        if (!win || win.is_override_redirect())
            return null;

        if (!TRACKED_WINDOW_TYPES.has(win.get_window_type()))
            return null;

        this._trackWindowLifecycle(win);

        const app = this._windowTracker?.get_window_app(win) ?? null;
        const appId = app && !app.is_window_backed() ? app.get_id() : null;
        const rawAppKey = appId || win.get_wm_class_instance() || win.get_wm_class() || null;

        return {
            id: win.get_id(),
            appKey: normalizeAppKey(rawAppKey),
            transientParentId: win.get_transient_for()?.get_id() ?? null,
        };
    }

    _trackWindowLifecycle(win) {
        const winId = win.get_id();
        if (this._windowSignals.has(winId))
            return;

        const signalId = win.connect('unmanaged', () => {
            const entry = this._windowSignals?.get(winId);
            if (entry) {
                entry.window.disconnect(entry.signalId);
                this._windowSignals.delete(winId);
            }
            this._controller?.onWindowClosed(winId);
        });

        this._windowSignals.set(winId, {window: win, signalId});
    }
}
