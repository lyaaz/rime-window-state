import IBus from 'gi://IBus';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    INPUT_MODE_KEY,
    findInputModeProperty,
    parseRimeMode,
    readRimeModeFromPropList,
} from '../src/rimeProperty.js';
import {
    DEFAULT_CONFIG,
    DEFAULT_PENDING_SWITCH_TIMEOUT_MS,
    RimeWindowStateController,
    normalizeAppKey,
} from '../src/stateController.js';

// ---------------------------------------------------------------------------
// Minimal zero-dependency test harness
// ---------------------------------------------------------------------------

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;
const failures = [];

function assert(condition, message = 'Assertion failed') {
    if (!condition)
        throw new Error(message);
}

function assertEqual(actual, expected, message = '') {
    if (actual !== expected) {
        const prefix = message ? `${message}: ` : '';
        throw new Error(`${prefix}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
}

function assertDeepEqual(actual, expected, message = '') {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) {
        const prefix = message ? `${message}: ` : '';
        throw new Error(`${prefix}expected ${e}, got ${a}`);
    }
}

function test(name, fn) {
    totalTests += 1;
    try {
        fn();
        passedTests += 1;
        print(`  PASS  ${name}`);
    } catch (err) {
        failedTests += 1;
        failures.push({name, err});
        printerr(`  FAIL  ${name}\n        ${err?.message ?? err}`);
    }
}

// ---------------------------------------------------------------------------
// Deterministic fake clock, timer & adapter harness
// ---------------------------------------------------------------------------

function createHarness(config = {}, {toggleReturn = true} = {}) {
    let nowMs = 1000;
    let nextTimerId = 1;
    const timers = new Map();
    const cancelledTimerIds = [];
    const debugLogs = [];
    let toggleCalls = 0;
    let currentToggleReturn = toggleReturn;

    const adapter = {
        activateToggle() {
            toggleCalls += 1;
            if (typeof currentToggleReturn === 'function')
                return currentToggleReturn(toggleCalls);
            return currentToggleReturn;
        },
        scheduleTimeout(delayMs, callback) {
            const id = nextTimerId++;
            timers.set(id, {
                id,
                dueAt: nowMs + Math.max(0, Math.round(delayMs)),
                callback,
            });
            return id;
        },
        cancelTimeout(timerId) {
            cancelledTimerIds.push(timerId);
            timers.delete(timerId);
        },
        getNowMs() {
            return nowMs;
        },
        logDebug(msg) {
            debugLogs.push(msg);
        },
    };

    const controller = new RimeWindowStateController(adapter, config);

    function advanceMs(deltaMs) {
        const target = nowMs + deltaMs;
        while (true) {
            let earliest = null;
            for (const timer of timers.values()) {
                if (timer.dueAt <= target && (!earliest || timer.dueAt < earliest.dueAt))
                    earliest = timer;
            }
            if (!earliest)
                break;
            nowMs = earliest.dueAt;
            timers.delete(earliest.id);
            earliest.callback();
        }
        nowMs = target;
    }

    return {
        controller,
        adapter,
        advanceMs,
        getNowMs: () => nowMs,
        getToggleCalls: () => toggleCalls,
        resetToggleCalls: () => {
            toggleCalls = 0;
        },
        setToggleReturn: val => {
            currentToggleReturn = val;
        },
        getActiveTimerCount: () => timers.size,
        getCancelledTimerIds: () => cancelledTimerIds,
        getDebugLogs: () => debugLogs,
    };
}

// ---------------------------------------------------------------------------
// Helpers for real gi://IBus & mock properties
// ---------------------------------------------------------------------------

function makeRealIBusProp({
    key,
    type = IBus.PropType.NORMAL,
    label = '',
    icon = '',
    state = IBus.PropState.UNCHECKED,
    subProps = null,
}) {
    const prop = IBus.Property.new(
        key,
        type,
        IBus.Text.new_from_string(label),
        icon,
        IBus.Text.new_from_string(''),
        true,
        true,
        state,
        subProps
    );
    return prop;
}

function makeRealPropList(props) {
    const list = new IBus.PropList();
    for (const p of props)
        list.append(p);
    return list;
}

function makeMockProp({key, icon = '', label = null, state = 0, subProps = null}) {
    return {
        get_key: () => key,
        get_icon: () => icon,
        get_label: () => (label === null ? null : {get_text: () => label}),
        get_state: () => state,
        get_sub_props: () => subProps,
    };
}

function makeMockPropList(items) {
    return {
        get(i) {
            return i >= 0 && i < items.length ? items[i] : null;
        },
    };
}

// ===========================================================================
// 1. src/rimeProperty.js tests (real gi://IBus + mocks)
// ===========================================================================

print('\n[rimeProperty.js]');

test('real IBus.Property: detects abc.png, zh.png, disabled.png regardless of state', () => {
    const abc = makeRealIBusProp({
        key: INPUT_MODE_KEY,
        label: 'Abc',
        icon: '/usr/share/ibus-rime/icons/abc.png',
        state: IBus.PropState.UNCHECKED,
    });
    const zh = makeRealIBusProp({
        key: INPUT_MODE_KEY,
        label: '朙月拼音',
        icon: '/usr/share/ibus-rime/icons/zh.png',
        state: IBus.PropState.UNCHECKED,
    });
    const zhChecked = makeRealIBusProp({
        key: INPUT_MODE_KEY,
        label: '中文',
        icon: '/usr/share/ibus-rime/icons/zh.png',
        state: IBus.PropState.CHECKED,
    });
    const disabled = makeRealIBusProp({
        key: INPUT_MODE_KEY,
        label: '維護',
        icon: '/usr/share/ibus-rime/icons/disabled.png',
        state: IBus.PropState.UNCHECKED,
    });

    assertEqual(parseRimeMode(abc), 'ascii');
    assertEqual(parseRimeMode(zh), 'chinese');
    assertEqual(parseRimeMode(zhChecked), 'chinese');
    assertEqual(parseRimeMode(disabled), 'disabled');
});

test('real IBus.PropList: finds InputMode among deploy/sync and reads mode', () => {
    const deploy = makeRealIBusProp({
        key: 'deploy',
        label: '部署',
        icon: '/usr/share/ibus-rime/icons/reload.png',
    });
    const inputMode = makeRealIBusProp({
        key: INPUT_MODE_KEY,
        label: 'Abc',
        icon: '/usr/share/ibus-rime/icons/abc.png',
    });
    const sync = makeRealIBusProp({
        key: 'sync',
        label: '同步',
        icon: '/usr/share/ibus-rime/icons/sync.png',
    });
    const propList = makeRealPropList([deploy, inputMode, sync]);

    const found = findInputModeProperty(propList);
    assert(found !== null, 'Expected to find InputMode');
    assertEqual(found.get_key(), INPUT_MODE_KEY);
    assertEqual(readRimeModeFromPropList(propList), 'ascii');
});

test('real IBus.PropList: finds InputMode nested inside MENU sub-props', () => {
    const nestedInputMode = makeRealIBusProp({
        key: INPUT_MODE_KEY,
        label: '雾凇拼音',
        icon: '/usr/share/ibus-rime/icons/zh.png',
    });
    const subList = makeRealPropList([nestedInputMode]);
    const menu = makeRealIBusProp({
        key: 'RimeMenu',
        type: IBus.PropType.MENU,
        label: 'Rime',
        icon: '',
        subProps: subList,
    });
    const rootList = makeRealPropList([menu]);

    const found = findInputModeProperty(rootList);
    assert(found !== null, 'Expected nested InputMode');
    assertEqual(found.get_key(), INPUT_MODE_KEY);
    assertEqual(readRimeModeFromPropList(rootList), 'chinese');
});

test('real IBus.Property: icon bare filename & fallback labels (Abc, 維護, 维护, custom schema)', () => {
    assertEqual(parseRimeMode(makeRealIBusProp({key: INPUT_MODE_KEY, icon: 'abc.png', label: '中文'})), 'ascii');
    assertEqual(parseRimeMode(makeRealIBusProp({key: INPUT_MODE_KEY, icon: 'zh.png', label: 'Abc'})), 'chinese');
    assertEqual(parseRimeMode(makeRealIBusProp({key: INPUT_MODE_KEY, icon: 'disabled.png', label: 'Abc'})), 'disabled');

    // Empty or unknown icon -> label fallback
    assertEqual(parseRimeMode(makeRealIBusProp({key: INPUT_MODE_KEY, icon: '', label: 'Abc'})), 'ascii');
    assertEqual(parseRimeMode(makeRealIBusProp({key: INPUT_MODE_KEY, icon: '', label: '  Abc  '})), 'ascii');
    assertEqual(parseRimeMode(makeRealIBusProp({key: INPUT_MODE_KEY, icon: '', label: '維護'})), 'disabled');
    assertEqual(parseRimeMode(makeRealIBusProp({key: INPUT_MODE_KEY, icon: '', label: '维护'})), 'disabled');
    assertEqual(parseRimeMode(makeRealIBusProp({key: INPUT_MODE_KEY, icon: '', label: '小鹤双拼'})), 'chinese');
    assertEqual(parseRimeMode(makeRealIBusProp({key: INPUT_MODE_KEY, icon: '/custom/unknown.png', label: '地球拼音'})), 'chinese');
    assertEqual(parseRimeMode(makeRealIBusProp({key: INPUT_MODE_KEY, icon: '', label: '   '})), null);
});

test('mock objects: nested MENU sub-props, cycle guard, null/empty lists', () => {
    assertEqual(findInputModeProperty(null), null);
    assertEqual(findInputModeProperty(undefined), null);
    assertEqual(findInputModeProperty({}), null);
    assertEqual(findInputModeProperty(makeMockPropList([])), null);
    assertEqual(readRimeModeFromPropList(null), null);
    assertEqual(parseRimeMode(null), null);
    assertEqual(parseRimeMode(undefined), null);
    assertEqual(parseRimeMode(makeMockProp({key: INPUT_MODE_KEY, icon: '', label: null})), null);

    // Cycle guard: cyclic sub-prop list must terminate and return null without stack overflow
    const cyclicItems = [];
    const cyclicList = makeMockPropList(cyclicItems);
    cyclicItems.push(makeMockProp({key: 'MenuA', subProps: cyclicList}));
    assertEqual(findInputModeProperty(cyclicList), null);

    // Cycle in first branch + valid InputMode in second branch
    const target = makeMockProp({key: INPUT_MODE_KEY, icon: '/opt/rime/abc.png', label: 'Abc'});
    const mixedItems = [];
    const mixedList = makeMockPropList(mixedItems);
    mixedItems.push(makeMockProp({key: 'LoopMenu', subProps: mixedList}));
    mixedItems.push(makeMockProp({key: 'RealMenu', subProps: makeMockPropList([target])}));
    assertEqual(findInputModeProperty(mixedList), target);
    assertEqual(readRimeModeFromPropList(mixedList), 'ascii');
});

// ===========================================================================
// 2. normalizeAppKey tests
// ===========================================================================

print('\n[normalizeAppKey]');

test('normalizeAppKey edge cases', () => {
    assertEqual(normalizeAppKey('org.gnome.Ptyxis.desktop'), 'org.gnome.ptyxis');
    assertEqual(normalizeAppKey('  ORG.GNOME.NAUTILUS.DESKTOP  '), 'org.gnome.nautilus');
    assertEqual(normalizeAppKey('kitty'), 'kitty');
    assertEqual(normalizeAppKey('Code'), 'code');
    assertEqual(normalizeAppKey('my.desktop.app.desktop'), 'my.desktop.app');
    assertEqual(normalizeAppKey('.desktop'), null);
    assertEqual(normalizeAppKey('   .DESKTOP  '), null);
    assertEqual(normalizeAppKey(''), null);
    assertEqual(normalizeAppKey('   '), null);
    assertEqual(normalizeAppKey(null), null);
    assertEqual(normalizeAppKey(undefined), null);
    assertEqual(normalizeAppKey(123), null);
});

// ===========================================================================
// 3. src/stateController.js tests
// ===========================================================================

print('\n[stateController.js]');

test('per-window switching A (chinese) <-> B (ascii): exact 1 toggle per mismatch, zero redundant toggles', () => {
    const h = createHarness({focusSettleDelayMs: 80});
    const {controller} = h;
    const winA = {id: 1, appKey: 'firefox'};
    const winB = {id: 2, appKey: 'kitty'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(80);
    assertEqual(controller.getWindowMode(1), 'chinese');
    assertEqual(h.getToggleCalls(), 0);

    // Focus B (new window, default keep -> keeps chinese), then user manually toggles to ascii
    controller.onFocusWindowChanged(winB);
    h.advanceMs(80);
    assertEqual(controller.getWindowMode(2), 'chinese');
    assertEqual(h.getToggleCalls(), 0);

    controller.onPropertyUpdated('ascii');
    assertEqual(controller.getWindowMode(2), 'ascii');
    assertEqual(controller.getWindowMode(1), 'chinese');

    // Switch B -> A: expects exactly 1 toggle (ascii -> chinese)
    controller.onFocusWindowChanged(winA);
    h.advanceMs(80);
    assertEqual(h.getToggleCalls(), 1);
    assertEqual(controller.pendingSwitch?.targetMode, 'chinese');
    assertEqual(controller.pendingSwitch?.windowId, 1);

    // Echo arrives
    controller.onPropertyUpdated('chinese');
    assertEqual(controller.pendingSwitch, null);
    assertEqual(controller.currentMode, 'chinese');
    assertEqual(h.getToggleCalls(), 1);

    // Extra focus-in while already matching -> zero redundant toggles
    controller.onIBusFocusIn();
    assertEqual(h.getToggleCalls(), 1);

    // Switch A -> B: expects exactly 1 toggle (chinese -> ascii)
    controller.onFocusWindowChanged(winB);
    h.advanceMs(80);
    assertEqual(h.getToggleCalls(), 2);
    assertEqual(controller.pendingSwitch?.targetMode, 'ascii');
    controller.onPropertyUpdated('ascii');
    assertEqual(controller.pendingSwitch, null);

    // Switch B -> B again (same mode) -> zero toggles
    controller.onFocusWindowChanged(winB);
    h.advanceMs(80);
    assertEqual(h.getToggleCalls(), 2);
});

test('manual user toggle while settled updates ONLY active window saved state', () => {
    const h = createHarness({focusSettleDelayMs: 50});
    const {controller} = h;
    const winA = {id: 10, appKey: 'editor'};
    const winB = {id: 20, appKey: 'terminal'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(50);
    controller.onFocusWindowChanged(winB);
    h.advanceMs(50);

    assertEqual(controller.getWindowMode(10), 'chinese');
    assertEqual(controller.getWindowMode(20), 'chinese');

    // Manual toggle on B while settled
    controller.onPropertyUpdated('ascii');
    assertEqual(controller.getWindowMode(20), 'ascii');
    assertEqual(controller.getWindowMode(10), 'chinese');

    // Manual toggle back to chinese on B
    controller.onPropertyUpdated('chinese');
    assertEqual(controller.getWindowMode(20), 'chinese');
    assertEqual(controller.getWindowMode(10), 'chinese');
});

test('programmatic toggle echo clears pendingSwitch; stale/out-of-order updates do not corrupt saved state', () => {
    const h = createHarness({focusSettleDelayMs: 80, pendingSwitchTimeoutMs: 250});
    const {controller} = h;
    const winA = {id: 1, appKey: 'app-a'};
    const winB = {id: 2, appKey: 'app-b'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(80);

    controller.onFocusWindowChanged(winB);
    h.advanceMs(80);
    controller.onPropertyUpdated('ascii'); // B = ascii

    // Switch B -> A (wants chinese)
    controller.onFocusWindowChanged(winA);

    // Stale property-updated during focus settle must NOT overwrite A's saved 'chinese'
    controller.onPropertyUpdated('ascii');
    assertEqual(controller.getWindowMode(1), 'chinese');

    // Focus settles -> triggers toggle ascii -> chinese
    h.advanceMs(80);
    assertEqual(h.getToggleCalls(), 1);
    assertEqual(controller.pendingSwitch?.targetMode, 'chinese');

    // Stale/out-of-order property-updated ('ascii') while waiting for 'chinese' is ignored
    h.advanceMs(30);
    controller.onPropertyUpdated('ascii');
    assert(controller.pendingSwitch !== null, 'pendingSwitch should stay armed on stale update');
    assertEqual(controller.getWindowMode(1), 'chinese');
    assertEqual(controller.getWindowMode(2), 'ascii');

    // Matching echo ('chinese') clears pendingSwitch cleanly
    h.advanceMs(20);
    controller.onPropertyUpdated('chinese');
    assertEqual(controller.pendingSwitch, null);
    assertEqual(controller.getWindowMode(1), 'chinese');
    assertEqual(h.getToggleCalls(), 1);
});

test('pendingSwitch expiry allows subsequent reconciliation after timeout', () => {
    const h = createHarness({focusSettleDelayMs: 50, pendingSwitchTimeoutMs: 200});
    const {controller} = h;
    const winA = {id: 1, appKey: 'a'};
    const winB = {id: 2, appKey: 'b'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(50);

    controller.onFocusWindowChanged(winB);
    h.advanceMs(50);
    controller.onPropertyUpdated('ascii');

    controller.onFocusWindowChanged(winA);
    h.advanceMs(50);
    assertEqual(h.getToggleCalls(), 1);
    assert(controller.pendingSwitch !== null);

    // While pendingSwitch is active, focus-in does NOT double-toggle
    h.advanceMs(100);
    controller.onIBusFocusIn();
    assertEqual(h.getToggleCalls(), 1);

    // After timeout expires (200ms total), focus-in can retry toggle
    h.advanceMs(100);
    controller.onIBusFocusIn();
    assertEqual(h.getToggleCalls(), 2);
});

test('onIBusFocusIn() cancels pending settle timer and applies immediately; missing focus-in falls back to delay', () => {
    const h = createHarness({focusSettleDelayMs: 100});
    const {controller} = h;
    const winA = {id: 1, appKey: 'a'};
    const winB = {id: 2, appKey: 'b'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(100);
    controller.onFocusWindowChanged(winB);
    h.advanceMs(100);
    controller.onPropertyUpdated('ascii'); // B = ascii

    // Switch to A: focus-in arrives at 15ms -> cancels timer and toggles immediately
    controller.onFocusWindowChanged(winA);
    assertEqual(controller.hasPendingApply, true);
    assertEqual(h.getActiveTimerCount(), 1);
    h.advanceMs(15);
    assertEqual(h.getToggleCalls(), 0);

    controller.onIBusFocusIn();
    assertEqual(controller.hasPendingApply, false);
    assertEqual(h.getActiveTimerCount(), 0);
    assertEqual(h.getToggleCalls(), 1);
    controller.onPropertyUpdated('chinese');

    // Switch back to B with NO focus-in -> waits full 100ms fallback delay
    controller.onFocusWindowChanged(winB);
    h.advanceMs(99);
    assertEqual(h.getToggleCalls(), 1);
    h.advanceMs(1);
    assertEqual(h.getToggleCalls(), 2);
    assertEqual(controller.hasPendingApply, false);
});

test('rapid A -> B -> C focus switches cancel intermediate timers and toggle only once for C', () => {
    const h = createHarness({
        focusSettleDelayMs: 80,
        appRules: {'app-b': 'ascii', 'app-c': 'ascii'},
    });
    const {controller} = h;
    const winA = {id: 1, appKey: 'app-a'};
    const winB = {id: 2, appKey: 'app-b'};
    const winC = {id: 3, appKey: 'app-c'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(80);
    assertEqual(h.getToggleCalls(), 0);

    const genBefore = controller.focusGeneration;
    controller.onFocusWindowChanged(winB);
    assertEqual(h.getActiveTimerCount(), 1);
    h.advanceMs(20);
    controller.onFocusWindowChanged(winC);
    assertEqual(h.getActiveTimerCount(), 1);
    assertEqual(controller.focusGeneration, genBefore + 2);

    // At +60ms (80ms since B, only 60ms since C), B's timer must have been cancelled
    h.advanceMs(60);
    assertEqual(h.getToggleCalls(), 0);

    // At +20ms (80ms since C), toggles once for C
    h.advanceMs(20);
    assertEqual(h.getToggleCalls(), 1);
    assertEqual(controller.pendingSwitch?.windowId, 3);
    assertEqual(controller.pendingSwitch?.targetMode, 'ascii');
});

test('disabled mode never triggers activateToggle()', () => {
    const h = createHarness({
        focusSettleDelayMs: 50,
        defaultMode: 'ascii',
    });
    const {controller} = h;
    const winA = {id: 1, appKey: 'a'};

    controller.onInputSourceChanged(true, 'disabled');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(50);
    controller.onIBusFocusIn();
    assertEqual(h.getToggleCalls(), 0);
    assertEqual(controller.pendingSwitch, null);

    // Transition from disabled -> chinese reconciles and toggles once to desired 'ascii'
    controller.onPropertyUpdated('chinese');
    assertEqual(h.getToggleCalls(), 1);
    assertEqual(controller.pendingSwitch?.targetMode, 'ascii');

    // If disabled arrives mid-pendingSwitch, pendingSwitch is cleared and no further toggles happen
    controller.onPropertyUpdated('disabled');
    assertEqual(controller.pendingSwitch, null);
    controller.onIBusFocusIn();
    assertEqual(h.getToggleCalls(), 1);
});

test('activateToggle() returning false does not arm pendingSwitch', () => {
    const h = createHarness({focusSettleDelayMs: 50, defaultMode: 'ascii'}, {toggleReturn: false});
    const {controller} = h;
    const winA = {id: 1, appKey: 'a'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(50);

    assertEqual(h.getToggleCalls(), 1);
    assertEqual(controller.pendingSwitch, null);

    // Once toggle starts succeeding, subsequent focus-in arms pendingSwitch normally
    h.setToggleReturn(true);
    controller.onIBusFocusIn();
    assertEqual(h.getToggleCalls(), 2);
    assertEqual(controller.pendingSwitch?.targetMode, 'ascii');
});

test('leaving rime cancels pending timers/switches; returning to rime restores focused window saved mode', () => {
    const h = createHarness({focusSettleDelayMs: 80});
    const {controller} = h;
    const winA = {id: 1, appKey: 'a'};
    const winB = {id: 2, appKey: 'b'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(80);
    controller.onPropertyUpdated('ascii'); // A = ascii

    // Start focus settle for B, then leave rime before it fires
    controller.onFocusWindowChanged(winB);
    assertEqual(controller.hasPendingApply, true);
    controller.onInputSourceChanged(false);
    assertEqual(controller.isRimeActive, false);
    assertEqual(controller.hasPendingApply, false);
    assertEqual(h.getActiveTimerCount(), 0);
    assertEqual(controller.pendingSwitch, null);
    assertEqual(controller.currentMode, null);

    // Focus back to A while on non-rime -> no timers, no toggles
    controller.onFocusWindowChanged(winA);
    assertEqual(h.getActiveTimerCount(), 0);
    h.advanceMs(200);
    assertEqual(h.getToggleCalls(), 0);

    // Return to rime (fresh session defaults to chinese) -> restores A's saved 'ascii'
    controller.onInputSourceChanged(true, 'chinese');
    assertEqual(controller.hasPendingApply, true);
    h.advanceMs(80);
    assertEqual(h.getToggleCalls(), 1);
    assertEqual(controller.pendingSwitch?.targetMode, 'ascii');
    assertEqual(controller.pendingSwitch?.windowId, 1);
    controller.onPropertyUpdated('ascii');
    assertEqual(controller.pendingSwitch, null);
});

test('suspend/resume (Overview / modal / lock) does not overwrite underlying window state and re-syncs on resume', () => {
    const h = createHarness({focusSettleDelayMs: 60});
    const {controller} = h;
    const winA = {id: 1, appKey: 'a'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(60);
    assertEqual(controller.getWindowMode(1), 'chinese');

    // Open Overview -> suspended
    controller.onSuspendedChanged(true);
    assertEqual(controller.suspended, true);

    // User toggles to ascii while typing in Overview search -> must NOT overwrite winA
    controller.onPropertyUpdated('ascii');
    assertEqual(controller.getWindowMode(1), 'chinese');
    assertEqual(controller.currentMode, 'ascii');
    assertEqual(h.getToggleCalls(), 0);

    // Close Overview -> resume with winA focused -> re-syncs back to chinese
    controller.onSuspendedChanged(false, winA);
    assertEqual(controller.suspended, false);
    h.advanceMs(60);
    assertEqual(h.getToggleCalls(), 1);
    assertEqual(controller.pendingSwitch?.targetMode, 'chinese');
    controller.onPropertyUpdated('chinese');
    assertEqual(controller.pendingSwitch, null);

    // Also test resume without focusedWinInfo argument (uses existing activeWindow)
    controller.onSuspendedChanged(true);
    controller.onPropertyUpdated('ascii');
    controller.onSuspendedChanged(false);
    h.advanceMs(60);
    assertEqual(h.getToggleCalls(), 2);
});

test('transient dialog inherits parent state when inheritTransientParent: true and does not when false', () => {
    // inheritTransientParent: true
    const h1 = createHarness({
        focusSettleDelayMs: 40,
        defaultMode: 'chinese',
        inheritTransientParent: true,
    });
    const parent = {id: 100, appKey: 'editor'};
    const dialog = {id: 101, appKey: 'editor', transientParentId: 100};

    h1.controller.onInputSourceChanged(true, 'ascii');
    h1.controller.onFocusWindowChanged(parent);
    h1.advanceMs(40);
    // Parent wants default 'chinese' -> toggle
    assertEqual(h1.getToggleCalls(), 1);
    h1.controller.onPropertyUpdated('chinese');
    // User manually toggles parent to ascii
    h1.controller.onPropertyUpdated('ascii');
    assertEqual(h1.controller.getWindowMode(100), 'ascii');

    // Focus transient dialog -> inherits parent's 'ascii' (not defaultMode 'chinese') -> 0 toggles
    h1.controller.onFocusWindowChanged(dialog);
    h1.advanceMs(40);
    assertEqual(h1.getToggleCalls(), 1);
    assertEqual(h1.controller.getWindowMode(101), 'ascii');

    // inheritTransientParent: false
    const h2 = createHarness({
        focusSettleDelayMs: 40,
        defaultMode: 'chinese',
        inheritTransientParent: false,
    });
    h2.controller.onInputSourceChanged(true, 'chinese');
    h2.controller.onFocusWindowChanged(parent);
    h2.advanceMs(40);
    h2.controller.onPropertyUpdated('ascii'); // parent = ascii

    // Dialog does NOT inherit parent -> uses defaultMode 'chinese' -> toggles ascii -> chinese
    h2.controller.onFocusWindowChanged(dialog);
    h2.advanceMs(40);
    assertEqual(h2.getToggleCalls(), 1);
    assertEqual(h2.controller.pendingSwitch?.targetMode, 'chinese');
});

test('memoryScope: "app" shares state across windows of the same appKey', () => {
    const h = createHarness({
        memoryScope: 'app',
        focusSettleDelayMs: 40,
        defaultMode: 'chinese',
    });
    const {controller} = h;
    const term1 = {id: 1, appKey: 'org.gnome.Ptyxis.desktop'};
    const term2 = {id: 2, appKey: 'org.gnome.ptyxis'};
    const browser = {id: 3, appKey: 'firefox'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(term1);
    h.advanceMs(40);
    controller.onPropertyUpdated('ascii'); // term1 -> ascii, app 'org.gnome.ptyxis' -> ascii
    assertEqual(controller.getAppMode('org.gnome.Ptyxis.desktop'), 'ascii');

    // Switch to browser (default chinese -> toggles ascii -> chinese)
    controller.onFocusWindowChanged(browser);
    h.advanceMs(40);
    assertEqual(h.getToggleCalls(), 1);
    controller.onPropertyUpdated('chinese');

    // Switch to brand-new term2 (same normalized appKey) -> shares 'ascii' -> toggles chinese -> ascii
    controller.onFocusWindowChanged(term2);
    h.advanceMs(40);
    assertEqual(h.getToggleCalls(), 2);
    assertEqual(controller.pendingSwitch?.targetMode, 'ascii');
    controller.onPropertyUpdated('ascii');

    // Window with null appKey in app scope falls back to per-window memory
    const anon = {id: 99, appKey: null};
    controller.onFocusWindowChanged(anon);
    h.advanceMs(40);
    assertEqual(h.getToggleCalls(), 3); // default chinese
    controller.onPropertyUpdated('chinese');
    assertEqual(controller.getWindowMode(99), 'chinese');
});

test('precedence: saved mode > transient parent > appRules > defaultMode (keep / ascii / chinese)', () => {
    const h = createHarness({
        memoryScope: 'window',
        defaultMode: 'chinese',
        inheritTransientParent: true,
        appRules: {
            'Code.desktop': 'ascii',
            kitty: 'ascii',
        },
        focusSettleDelayMs: 40,
    });
    const {controller} = h;

    // 1. No saved mode, no parent, no appRule -> defaultMode ('chinese')
    assertEqual(controller.resolveDesiredMode({id: 1, appKey: 'firefox'}), 'chinese');

    // 2. appRule overrides defaultMode
    assertEqual(controller.resolveDesiredMode({id: 2, appKey: 'code'}), 'ascii');
    assertEqual(controller.resolveDesiredMode({id: 3, appKey: 'KITTY.DESKTOP'}), 'ascii');

    // 3. Transient parent overrides appRule
    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged({id: 10, appKey: 'firefox'});
    h.advanceMs(40); // window 10 saved as 'chinese'
    assertEqual(
        controller.resolveDesiredMode({id: 11, appKey: 'code', transientParentId: 10}),
        'chinese'
    );

    // 4. Saved mode on window itself overrides transient parent
    controller.onFocusWindowChanged({id: 11, appKey: 'code', transientParentId: 10});
    h.advanceMs(40); // inherits chinese
    controller.onPropertyUpdated('ascii'); // manually saved as ascii
    assertEqual(
        controller.resolveDesiredMode({id: 11, appKey: 'code', transientParentId: 10}),
        'ascii'
    );

    // 5. defaultMode = 'keep' returns null when nothing else matches
    controller.updateConfig({
        ...DEFAULT_CONFIG,
        defaultMode: 'keep',
        appRules: {kitty: 'ascii'},
    });
    assertEqual(controller.resolveDesiredMode({id: 99, appKey: 'unknown'}), null);
    assertEqual(controller.resolveDesiredMode({id: 100, appKey: 'kitty'}), 'ascii');

    // 6. defaultMode = 'ascii'
    controller.updateConfig({
        ...DEFAULT_CONFIG,
        defaultMode: 'ascii',
        appRules: {},
    });
    assertEqual(controller.resolveDesiredMode({id: 101, appKey: 'unknown'}), 'ascii');
});

test('onWindowClosed(id) cleans up state and active timers; destroy() cancels pending timers and blocks further calls', () => {
    const h = createHarness({focusSettleDelayMs: 100, debugLogging: true});
    const {controller} = h;
    const winA = {id: 1, appKey: 'a'};
    const winB = {id: 2, appKey: 'b'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(100);
    assertEqual(controller.getWindowMode(1), 'chinese');

    // Close A while active
    controller.onWindowClosed(1);
    assertEqual(controller.getWindowMode(1), null);
    assertEqual(controller.activeWindow, null);

    // Focus B (schedules pending timer), then close B before timer fires -> cancels timer
    controller.onFocusWindowChanged(winB);
    assertEqual(controller.hasPendingApply, true);
    assertEqual(h.getActiveTimerCount(), 1);
    controller.onWindowClosed(2);
    assertEqual(controller.hasPendingApply, false);
    assertEqual(h.getActiveTimerCount(), 0);

    // Schedule another timer, then destroy() -> cancels pending timer and clears state
    controller.onFocusWindowChanged({id: 3, appKey: 'c'});
    assertEqual(h.getActiveTimerCount(), 1);
    controller.destroy();
    assertEqual(h.getActiveTimerCount(), 0);
    assertEqual(controller.hasPendingApply, false);
    assertEqual(controller.pendingSwitch, null);
    assertEqual(controller.activeWindow, null);

    // Calls after destroy() are no-ops
    controller.onFocusWindowChanged({id: 4, appKey: 'd'});
    controller.onIBusFocusIn();
    controller.onPropertyUpdated('ascii');
    controller.onInputSourceChanged(true, 'chinese');
    controller.onSuspendedChanged(false, {id: 4, appKey: 'd'});
    assertEqual(h.getActiveTimerCount(), 0);
    assertEqual(h.getToggleCalls(), 0);
    assert(h.getDebugLogs().length > 0, 'Expected debug logs when debugLogging is true');
});

test('rapid switch while pendingSwitch in flight defers reconciliation until echo arrives', () => {
    const h = createHarness({focusSettleDelayMs: 50, pendingSwitchTimeoutMs: 250});
    const {controller} = h;
    const winA = {id: 1, appKey: 'a'};
    const winB = {id: 2, appKey: 'b'};
    const winC = {id: 3, appKey: 'c'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(50);
    controller.onFocusWindowChanged(winC);
    h.advanceMs(50);
    controller.onFocusWindowChanged(winB);
    h.advanceMs(50);
    controller.onPropertyUpdated('ascii'); // B = ascii; A = chinese, C = chinese

    // Switch B -> A -> settles -> toggles ascii -> chinese for A (windowId: 1)
    controller.onFocusWindowChanged(winA);
    h.advanceMs(50);
    assertEqual(h.getToggleCalls(), 1);
    assertEqual(controller.pendingSwitch?.windowId, 1);

    // Before echo arrives, switch A -> B and focus-in arrives immediately
    controller.onFocusWindowChanged(winB);
    controller.onIBusFocusIn();
    // Must wait on opposite pending switch instead of double-toggling
    assertEqual(h.getToggleCalls(), 1);

    // Echo 'chinese' arrives for A -> clears pendingSwitch and reconciles B (toggles chinese -> ascii)
    controller.onPropertyUpdated('chinese');
    assertEqual(h.getToggleCalls(), 2);
    assertEqual(controller.pendingSwitch?.windowId, 2);
    assertEqual(controller.pendingSwitch?.targetMode, 'ascii');
    assertEqual(controller.getWindowMode(2), 'ascii');
});

test('onPropertiesRegistered restores saved state on xkb -> rime return without clobbering (before & after settle)', () => {
    const h = createHarness({focusSettleDelayMs: 50});
    const {controller} = h;
    const winA = {id: 1, appKey: 'terminal'};

    controller.onInputSourceChanged(true, 'chinese');
    controller.onFocusWindowChanged(winA);
    h.advanceMs(50);
    controller.onPropertyUpdated('ascii'); // A = ascii
    assertEqual(controller.getWindowMode(1), 'ascii');

    // Leave rime -> xkb
    controller.onInputSourceChanged(false);

    // Case 1: Return to rime with initialMode = null; properties-registered arrives AFTER settle timer expires
    controller.onInputSourceChanged(true, null);
    h.advanceMs(50); // settle timer fires while currentMode is null -> skips reconcile
    assertEqual(h.getToggleCalls(), 0);
    assertEqual(controller.hasPendingApply, false);

    // Fresh ibus-rime session registers default 'chinese' -> must reconcile to saved 'ascii', NOT clobber A!
    controller.onPropertiesRegistered('chinese');
    assertEqual(controller.getWindowMode(1), 'ascii');
    assertEqual(h.getToggleCalls(), 1);
    assertEqual(controller.pendingSwitch?.targetMode, 'ascii');
    controller.onPropertyUpdated('ascii');
    assertEqual(controller.pendingSwitch, null);

    // Case 2: Return to rime with initialMode = null; properties-registered arrives BEFORE settle timer
    controller.onInputSourceChanged(false);
    controller.onInputSourceChanged(true, null);
    h.advanceMs(10);
    controller.onPropertiesRegistered('chinese');
    assertEqual(h.getToggleCalls(), 1); // waits for focus settle or focus-in
    h.advanceMs(40);
    assertEqual(h.getToggleCalls(), 2);
    assertEqual(controller.pendingSwitch?.targetMode, 'ascii');
    controller.onPropertyUpdated('ascii');
    assertEqual(controller.pendingSwitch, null);

    // Case 3: Unexpected re-registration while settled & toggleable still reconciles instead of recording manual toggle
    controller.onPropertiesRegistered('chinese');
    assertEqual(controller.getWindowMode(1), 'ascii');
    assertEqual(h.getToggleCalls(), 3);
    assertEqual(controller.pendingSwitch?.targetMode, 'ascii');

    // Case 4: ready(false) clears mode & pendingSwitch via onPropertyUpdated(null); reconnect reconciles cleanly
    controller.onPropertyUpdated(null);
    assertEqual(controller.currentMode, null);
    assertEqual(controller.pendingSwitch, null);
    controller.onPropertiesRegistered('chinese');
    assertEqual(h.getToggleCalls(), 4);
    assertEqual(controller.pendingSwitch?.targetMode, 'ascii');
});

// ===========================================================================
// 4. Schema & metadata consistency sanity check (when compiled schema exists)
// ===========================================================================

print('\n[schema & config defaults]');

test('DEFAULT_CONFIG matches GSettings schema contract', () => {
    assertEqual(DEFAULT_CONFIG.memoryScope, 'window');
    assertEqual(DEFAULT_CONFIG.defaultMode, 'keep');
    assertEqual(DEFAULT_CONFIG.inheritTransientParent, true);
    assertEqual(DEFAULT_CONFIG.focusSettleDelayMs, 80);
    assertDeepEqual(DEFAULT_CONFIG.appRules, {});
    assertEqual(DEFAULT_CONFIG.debugLogging, false);
    assertEqual(DEFAULT_PENDING_SWITCH_TIMEOUT_MS, 250);

    // Verify compiled schema if present
    const schemaDir = GLib.build_filenamev([GLib.get_current_dir(), 'src', 'schemas']);
    const compiledFile = Gio.File.new_for_path(GLib.build_filenamev([schemaDir, 'gschemas.compiled']));
    if (compiledFile.query_exists(null)) {
        const source = Gio.SettingsSchemaSource.new_from_directory(schemaDir, null, false);
        const schema = source.lookup('org.gnome.shell.extensions.rime-window-state', true);
        assert(schema !== null, 'Schema org.gnome.shell.extensions.rime-window-state not found');

        const backend = Gio.memory_settings_backend_new();
        const settings = Gio.Settings.new_full(schema, backend, null);
        assertEqual(settings.get_string('memory-scope'), DEFAULT_CONFIG.memoryScope);
        assertEqual(settings.get_string('default-mode'), DEFAULT_CONFIG.defaultMode);
        assertEqual(settings.get_boolean('inherit-transient-parent'), DEFAULT_CONFIG.inheritTransientParent);
        assertEqual(settings.get_int('focus-settle-delay-ms'), DEFAULT_CONFIG.focusSettleDelayMs);
        assertDeepEqual(settings.get_value('app-default-rules').deepUnpack(), {});
        assertEqual(settings.get_boolean('debug-logging'), DEFAULT_CONFIG.debugLogging);
    }
});

// ---------------------------------------------------------------------------
// Summary & exit code
// ---------------------------------------------------------------------------

print(`\nSummary: ${passedTests}/${totalTests} passed, ${failedTests} failed.`);

if (failedTests > 0) {
    for (const {name, err} of failures)
        printerr(`FAILED: ${name}: ${err?.stack ?? err}`);
    imports.system.exit(1);
}
