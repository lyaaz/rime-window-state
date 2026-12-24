import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const MEMORY_SCOPES = [
    {value: 'window', label: 'Per Window'},
    {value: 'app', label: 'Per Application'},
];

const DEFAULT_MODES = [
    {value: 'keep', label: 'Keep Current'},
    {value: 'ascii', label: 'English (ASCII)'},
    {value: 'chinese', label: 'Chinese (Rime)'},
];

const RULE_MODES = [
    {value: 'ascii', label: 'English (ASCII)'},
    {value: 'chinese', label: 'Chinese (Rime)'},
];

function normalizeAppKey(input) {
    return input.trim().toLowerCase().replace(/\.desktop$/, '');
}

function indexOfOption(options, value) {
    const index = options.findIndex(option => option.value === value);
    return index >= 0 ? index : 0;
}

function readAppRules(settings) {
    const unpacked = settings.get_value('app-default-rules').deepUnpack();
    const rules = {};
    for (const [key, value] of Object.entries(unpacked)) {
        const normalized = normalizeAppKey(key);
        if (normalized && (value === 'ascii' || value === 'chinese'))
            rules[normalized] = value;
    }
    return rules;
}

function writeAppRules(settings, rules) {
    settings.set_value('app-default-rules', new GLib.Variant('a{ss}', rules));
}

export default class RimeWindowStatePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const signalIds = [];

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'input-keyboard-symbolic',
        });
        window.add(page);

        // --- Behavior ---
        const behaviorGroup = new Adw.PreferencesGroup({
            title: 'Behavior',
            description: 'Configure how ibus-rime Chinese/English state is remembered and restored across windows.',
        });
        page.add(behaviorGroup);

        const memoryScopeRow = new Adw.ComboRow({
            title: 'Memory Scope',
            subtitle: 'Track state independently for each window or share state across windows of the same application',
            model: Gtk.StringList.new(MEMORY_SCOPES.map(option => option.label)),
            selected: indexOfOption(MEMORY_SCOPES, settings.get_string('memory-scope')),
        });
        memoryScopeRow.connect('notify::selected', () => {
            const option = MEMORY_SCOPES[memoryScopeRow.selected];
            if (option && settings.get_string('memory-scope') !== option.value)
                settings.set_string('memory-scope', option.value);
        });
        signalIds.push(settings.connect('changed::memory-scope', () => {
            const idx = indexOfOption(MEMORY_SCOPES, settings.get_string('memory-scope'));
            if (memoryScopeRow.selected !== idx)
                memoryScopeRow.selected = idx;
        }));
        behaviorGroup.add(memoryScopeRow);

        const defaultModeRow = new Adw.ComboRow({
            title: 'Default Mode for New Windows',
            subtitle: 'Initial mode when a newly focused window has no saved state or matching application rule',
            model: Gtk.StringList.new(DEFAULT_MODES.map(option => option.label)),
            selected: indexOfOption(DEFAULT_MODES, settings.get_string('default-mode')),
        });
        defaultModeRow.connect('notify::selected', () => {
            const option = DEFAULT_MODES[defaultModeRow.selected];
            if (option && settings.get_string('default-mode') !== option.value)
                settings.set_string('default-mode', option.value);
        });
        signalIds.push(settings.connect('changed::default-mode', () => {
            const idx = indexOfOption(DEFAULT_MODES, settings.get_string('default-mode'));
            if (defaultModeRow.selected !== idx)
                defaultModeRow.selected = idx;
        }));
        behaviorGroup.add(defaultModeRow);

        const inheritTransientRow = new Adw.SwitchRow({
            title: 'Inherit Transient Parent State',
            subtitle: 'Dialogs and transient windows start with their parent window\'s saved mode',
        });
        settings.bind(
            'inherit-transient-parent',
            inheritTransientRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        behaviorGroup.add(inheritTransientRow);

        const settleDelayRow = new Adw.SpinRow({
            title: 'Focus Settle Delay (ms)',
            subtitle: 'Wait time after focus change before applying saved state if IBus focus-in has not arrived (0–500 ms)',
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 500,
                step_increment: 10,
                page_increment: 50,
                value: settings.get_int('focus-settle-delay-ms'),
            }),
            numeric: true,
        });
        settleDelayRow.connect('notify::value', () => {
            const value = Math.round(settleDelayRow.value);
            if (settings.get_int('focus-settle-delay-ms') !== value)
                settings.set_int('focus-settle-delay-ms', value);
        });
        signalIds.push(settings.connect('changed::focus-settle-delay-ms', () => {
            const value = settings.get_int('focus-settle-delay-ms');
            if (Math.round(settleDelayRow.value) !== value)
                settleDelayRow.value = value;
        }));
        behaviorGroup.add(settleDelayRow);

        // --- Per-Application Default Rules ---
        const rulesGroup = new Adw.PreferencesGroup({
            title: 'Per-Application Default Rules',
            description: 'Set a default initial mode for specific apps using app ID (without .desktop) or WM_CLASS (e.g. org.gnome.ptyxis, kitty, code).',
        });
        page.add(rulesGroup);

        const addRuleRow = new Adw.EntryRow({
            title: 'App ID or WM_CLASS',
        });

        const addModeDropdown = new Gtk.DropDown({
            model: Gtk.StringList.new(RULE_MODES.map(option => option.label)),
            selected: 0,
            valign: Gtk.Align.CENTER,
        });
        addRuleRow.add_suffix(addModeDropdown);

        const addButton = new Gtk.Button({
            label: 'Add',
            valign: Gtk.Align.CENTER,
            sensitive: false,
            css_classes: ['suggested-action'],
        });
        addRuleRow.add_suffix(addButton);

        const commitNewRule = () => {
            const appKey = normalizeAppKey(addRuleRow.text);
            if (!appKey)
                return;

            const modeOption = RULE_MODES[addModeDropdown.selected] ?? RULE_MODES[0];
            const rules = readAppRules(settings);
            rules[appKey] = modeOption.value;
            writeAppRules(settings, rules);
            addRuleRow.text = '';
        };

        addRuleRow.connect('notify::text', () => {
            addButton.sensitive = normalizeAppKey(addRuleRow.text).length > 0;
        });
        addRuleRow.connect('entry-activated', commitNewRule);
        addButton.connect('clicked', commitNewRule);
        rulesGroup.add(addRuleRow);

        let dynamicRows = [];

        const rebuildRuleRows = () => {
            for (const row of dynamicRows)
                rulesGroup.remove(row);
            dynamicRows = [];

            const rules = readAppRules(settings);
            const appKeys = Object.keys(rules).sort();

            if (appKeys.length === 0) {
                const emptyRow = new Adw.ActionRow({
                    title: 'No application rules configured',
                    subtitle: 'New windows will use the global default mode above.',
                    sensitive: false,
                });
                rulesGroup.add(emptyRow);
                dynamicRows.push(emptyRow);
                return;
            }

            for (const appKey of appKeys) {
                const modeValue = rules[appKey];
                const row = new Adw.ActionRow({
                    title: appKey,
                    use_markup: false,
                });

                const modeDropdown = new Gtk.DropDown({
                    model: Gtk.StringList.new(RULE_MODES.map(option => option.label)),
                    selected: indexOfOption(RULE_MODES, modeValue),
                    valign: Gtk.Align.CENTER,
                });
                modeDropdown.connect('notify::selected', () => {
                    const option = RULE_MODES[modeDropdown.selected];
                    if (!option)
                        return;
                    const currentRules = readAppRules(settings);
                    if (currentRules[appKey] !== option.value) {
                        currentRules[appKey] = option.value;
                        writeAppRules(settings, currentRules);
                    }
                });
                row.add_suffix(modeDropdown);

                const deleteButton = new Gtk.Button({
                    icon_name: 'user-trash-symbolic',
                    valign: Gtk.Align.CENTER,
                    tooltip_text: `Remove rule for ${appKey}`,
                    css_classes: ['flat'],
                });
                deleteButton.connect('clicked', () => {
                    const currentRules = readAppRules(settings);
                    if (Object.prototype.hasOwnProperty.call(currentRules, appKey)) {
                        delete currentRules[appKey];
                        writeAppRules(settings, currentRules);
                    }
                });
                row.add_suffix(deleteButton);

                rulesGroup.add(row);
                dynamicRows.push(row);
            }
        };

        rebuildRuleRows();
        signalIds.push(settings.connect('changed::app-default-rules', rebuildRuleRows));

        // --- Diagnostics ---
        const diagnosticsGroup = new Adw.PreferencesGroup({
            title: 'Diagnostics',
        });
        page.add(diagnosticsGroup);

        const debugLoggingRow = new Adw.SwitchRow({
            title: 'Debug Logging',
            subtitle: 'Write detailed focus and ibus-rime state transition logs to the GNOME Shell journal',
        });
        settings.bind(
            'debug-logging',
            debugLoggingRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        diagnosticsGroup.add(debugLoggingRow);

        window.connect('close-request', () => {
            for (const id of signalIds)
                settings.disconnect(id);
            signalIds.length = 0;
            return false;
        });
    }
}
