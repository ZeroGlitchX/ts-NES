// Input codes are browser buttons (B0) or signed axis directions (A1-).
export interface Pad {
    id: string;
    index: number;
    mapping: string;
    buttons: ReadonlyArray<{ pressed: boolean }>;
    axes: readonly number[];
}

export const controls = ["up", "down", "left", "right", "a", "b", "select", "start"] as const;
export type Control = typeof controls[number];
export type Bindings = Record<Control, string[]>;
export const labels = {
    up: "Up", down: "Down", left: "Left", right: "Right",
    a: "A", b: "B", select: "Select", start: "Start", l: "L shoulder", r: "R shoulder"
};
const bits = { up: 16, down: 32, left: 64, right: 128, a: 1, b: 2, select: 4, start: 8 };

export function profileId(pad: Pad): string {
    return [pad.id, pad.mapping, pad.buttons.length, pad.axes.length].join("|");
}

export function padName(pad: Pad): string {
    if (/8bitdo.*n30\b/i.test(pad.id)) return "8BitDo N30";
    if (/xbox/i.test(pad.id)) return "Xbox";
    if (/0079.*0011|switch co.*usb gamepad/i.test(pad.id)) return "USB Gamepad";
    return pad.id?.split(" (")[0].trim() || "Controller";
}

export function readInputs(pad: Pad): string[] {
    const inputs: string[] = [];
    pad.buttons.forEach((button, i) => { if (button?.pressed) inputs.push("B" + i); });
    pad.axes.forEach((axis, i) => {
        if (Math.abs(axis) > 0.5 && Math.abs(axis) <= 1) inputs.push("A" + i + (axis < 0 ? "-" : "+"));
    });
    return inputs;
}

function available(pad: Pad, code: string): boolean {
    if (/^B\d+$/.test(code)) return +code.slice(1) < pad.buttons.length;
    return /^A\d+[+-]$/.test(code) && +code.slice(1, -1) < pad.axes.length;
}

export function bindings(pad: Pad, saved = ""): Bindings {
    if (saved) {
        try {
            const map = JSON.parse(saved);
            if (controls.every(key => Array.isArray(map?.[key]) && map[key].every((code: unknown) =>
                typeof code === "string" && available(pad, code)))) return map;
        } catch { /* A bad profile should never prevent startup. */ }
    }
    const direction = (button: number, axis: number, sign: string) => {
        const codes = ["B" + button, "A" + axis + sign];
        if (pad.mapping !== "standard" && pad.axes.length >= 8) codes.push("A" + (axis + 6) + sign);
        return codes;
    };
    const map: Bindings = {
        up: direction(12, 1, "-"), down: direction(13, 1, "+"),
        left: direction(14, 0, "-"), right: direction(15, 0, "+"),
        a: ["B0", "B3"], b: ["B1", "B2"],
        select: ["B8", "B10"], start: ["B9", "B11"]
    };
    for (const key of controls) map[key] = map[key].filter(code => available(pad, code));
    return map;
}

export function bind(map: Bindings, key: Control, code: string): void {
    const other = controls.find(k => map[k].includes(code));
    if (other === key) return;
    if (other) map[other] = map[key];
    map[key] = [code];
}

export function maskFor(map: Bindings, inputs: string[]): number {
    let mask = 0;
    for (const key of controls) {
        if (map[key].some(code => inputs.includes(code))) mask |= bits[key];
    }
    return mask;
}

// Reserve pinned controllers first. Never route one physical pad to both players.
export function assignPorts(ids: string[], desired: string[], previous: string[]): string[] {
    const free = new Set(ids);
    const ports = desired.map(id => id && free.delete(id) ? id : "");
    for (const i of [0, 1]) {
        if (!desired[i] && free.delete(previous[i])) ports[i] = previous[i];
    }
    for (const i of [0, 1]) {
        if (desired[i] || ports[i]) continue;
        ports[i] = free.values().next().value ?? "";
        free.delete(ports[i]);
    }
    return ports;
}

export class ButtonTest {
    readonly order: (keyof typeof labels)[];
    readonly results: string[] = [];
    private readonly rest: string[];
    waiting = true;
    conflict = "";

    constructor(inputs: string[], readonly keys: readonly Control[] = controls) {
        this.order = [...keys, "l", "r"];
        // Some unpressed triggers rest at -1. Held buttons must still be released.
        this.rest = inputs.filter(code => /^A[2-5]-$/.test(code));
    }

    get current() { return this.order[this.results.length]; }

    sample(inputs: string[]): void {
        const active = inputs.filter(code => !this.rest.includes(code));
        if (!active.length) { this.waiting = false; return; }
        if (this.waiting || !this.current) return;
        this.waiting = true;
        const prior = this.results.indexOf(active[0]);
        if (active.length > 1) this.conflict = "Press one control at a time.";
        else if (prior >= 0) this.conflict = "Already used for " + labels[this.order[prior]] + ".";
        else {
            this.conflict = "";
            this.results.push(active[0]);
        }
    }

    back(): void {
        this.conflict = "";
        this.results.pop();
        this.waiting = true;
    }

    skip(): void {
        if (this.current) this.results.push("");
        this.conflict = "";
        this.waiting = true;
    }

    mapping(original: Bindings): Bindings | undefined {
        if (this.current || this.waiting || this.keys.some((_, i) => !this.results[i])) return;
        const map = { ...original };
        // Preserve compatible alternatives such as the stick alongside the D-pad.
        for (const key of controls) {
            const input = this.results[this.keys.indexOf(key)];
            map[key] = input && !original[key].includes(input) ? [input] :
                original[key].filter(c => c === input || !this.results.includes(c));
        }
        return map;
    }
}
