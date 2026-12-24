export const INPUT_MODE_KEY = 'InputMode';

/**
 * Recursively locates the IBus.Property with key === 'InputMode' in an IBus.PropList.
 *
 * @param {object | null | undefined} propList - An IBus.PropList (or duck-typed equivalent).
 * @returns {object | null} The matching IBus.Property or null if not found.
 */
export function findInputModeProperty(propList) {
    return _findInputModeProperty(propList, new Set());
}

function _findInputModeProperty(propList, visited) {
    if (!propList || typeof propList.get !== 'function' || visited.has(propList))
        return null;

    visited.add(propList);

    for (let i = 0; ; i++) {
        const prop = propList.get(i);
        if (!prop)
            break;

        if (prop.get_key?.() === INPUT_MODE_KEY)
            return prop;

        const subProps = prop.get_sub_props?.();
        if (subProps && typeof subProps.get === 'function') {
            const match = _findInputModeProperty(subProps, visited);
            if (match)
                return match;
        }
    }

    return null;
}

/**
 * Parses the active ibus-rime mode from its InputMode IBus.Property.
 *
 * ibus-engine-rime never updates prop.get_state() (always UNCHECKED), so this
 * inspects prop.get_icon() as the primary signal and prop.get_label() as fallback.
 *
 * @param {object | null | undefined} prop - An IBus.Property (or duck-typed equivalent).
 * @returns {'ascii' | 'chinese' | 'disabled' | null}
 */
export function parseRimeMode(prop) {
    if (!prop)
        return null;

    const icon = prop.get_icon?.();
    if (typeof icon === 'string' && icon.length > 0) {
        if (icon.endsWith('/abc.png') || icon === 'abc.png')
            return 'ascii';
        if (icon.endsWith('/zh.png') || icon === 'zh.png')
            return 'chinese';
        if (icon.endsWith('/disabled.png') || icon === 'disabled.png')
            return 'disabled';
    }

    const label = prop.get_label?.()?.get_text?.();
    if (typeof label === 'string') {
        const trimmed = label.trim();
        if (trimmed.length === 0)
            return null;
        if (trimmed === 'Abc')
            return 'ascii';
        if (trimmed === '維護' || trimmed === '维护')
            return 'disabled';
        return 'chinese';
    }

    return null;
}

/**
 * Convenience helper to locate and parse the InputMode property from a PropList.
 *
 * @param {object | null | undefined} propList
 * @returns {'ascii' | 'chinese' | 'disabled' | null}
 */
export function readRimeModeFromPropList(propList) {
    return parseRimeMode(findInputModeProperty(propList));
}
