import { bind, bindings, ButtonTest, controls, labels, maskFor, padName, profileId, readInputs,
    type Bindings, type Control, assignPorts } from "./padBindings.js";

interface Host {
    running(): boolean;
    suspend(): void;
    resume(): void;
    signal: AbortSignal;
    output(player: number, mask: number): void;
}

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function text(node: Node, value: string) {
    if (node.textContent !== value) node.textContent = value;
}
function load(key: string) {
    try { return localStorage.getItem("nes_" + key) ?? ""; }
    catch { return ""; }
}
function save(key: string, value: string) {
    try { localStorage.setItem("nes_" + key, value); }
    catch { /* Remaps still work for this session. */ }
}

interface Report {
    pad: Gamepad;
    id: string;
    inputs: string[];
    pressed: string[];
}

export function setupGamepads(host: Host) {
    const dialog = element<HTMLDialogElement>("pad-dialog");
    const status = element("gamepadStatus");
    const grid = element("bindings");
    const select = element<HTMLSelectElement>("pad-select");
    const testButton = element<HTMLButtonElement>("pad-test");
    const defaults = element<HTMLButtonElement>("pad-defaults");
    const help = element("pad-help");
    const results = element("test-results");
    const apply = element<HTMLButtonElement>("test-apply");
    const buttons = new Map<Control, HTMLButtonElement>();
    const profiles = new Map<string, Bindings>();
    const desired = [load("pad0"), load("pad1")];
    const blocked = new Set<string>();
    let previous = new Map<string, string[]>();
    let active: Report | undefined;
    let capture: Control | undefined;
    let test: ButtonTest | undefined;
    let devices = "", lastStep = "", notice = "";
    let frame = 0, resumeAfter = false;
    let player = 0;
    let ports: string[] = [];
    const port = element<HTMLSelectElement>("pad-player");

    function key(pad: Gamepad) {
        return "bindings_" + profileId(pad);
    }
    function profile(pad: Gamepad) {
        const id = key(pad);
        if (!profiles.has(id)) profiles.set(id, bindings(pad, load(id)));
        return profiles.get(id)!;
    }
    function store(map?: Bindings) {
        if (!active) return;
        const id = key(active.pad);
        if (map) profiles.set(id, map);
        else profiles.delete(id);
        save(id, map ? JSON.stringify(map) : "");
        capture = undefined;
    }

    function showTest(draft?: ButtonTest) {
        test = draft;
        capture = undefined;
        notice = lastStep = "";
        text(element("pad-heading"), test ? "Button test" : "Gamepad setup");
        element("pad-options").hidden = element("pad-actions").hidden = !!test;
        element("button-test").hidden = !test;
        grid.hidden = !!test || !active;
        if (test) {
            results.replaceChildren(...test.order.map(name => {
                const cell = document.createElement("div");
                cell.append(labels[name], document.createElement("small"));
                return cell;
            }));
            element("test-cancel").focus();
        } else if (dialog.open) testButton.focus();
    }

    function runTest(draft: ButtonTest, map: Bindings, inputs: string[]) {
        draft.sample(inputs);
        const step = draft.results.length;
        const state = [step, draft.conflict, draft.waiting].join();
        if (state === lastStep) return;
        lastStep = state;
        draft.order.forEach((_, i) => {
            const cell = results.children[i];
            if (i === step) cell.setAttribute("aria-current", "step");
            else cell.removeAttribute("aria-current");
            text(cell.lastChild!, i < step ? draft.results[i] || "Skip" : i === step ? "Press" : "—");
        });
        element<HTMLButtonElement>("test-back").disabled = !step;
        element("test-skip").hidden = !draft.current;
        apply.hidden = !!draft.current || draft.waiting;
        if (draft.waiting) text(help, "Release the controls to continue.");
        else if (draft.current) {
            const hint = draft.conflict || "Release between presses. Skip any missing control.";
            text(help, `${step + 1} of ${draft.order.length} · Press ${labels[draft.current]}. ${hint}`);
        } else {
            apply.disabled = !draft.mapping(map);
            text(help, apply.disabled ? "Use Back to fill in any skipped console controls. Shoulders are optional." :
                "Review your mapping. To use a shoulder button, assign it manually in setup.");
        }
    }

    function monitor(reports: Report[], message: string) {
        const list = JSON.stringify([player, desired, ...reports.map(r => r.id)]);
        if (list !== devices) {
            devices = list;
            select.replaceChildren(new Option("Automatic · first available", ""));
            for (const { pad, id } of reports) {
                const option = new Option(padName(pad) + " · " + (pad.mapping || "USB / raw") + " · " + (pad.index + 1), id);
                option.title = pad.id;
                select.add(option);
            }
            if (desired[player] && !reports.some(r => r.id === desired[player])) {
                select.add(new Option("Selected pad disconnected", desired[player]));
            }
            select.value = desired[player];
        }
        const pad = active?.pad;
        const inputs = active?.inputs ?? [];
        const name = element("pad-name");
        text(name, pad ? padName(pad) : "No controller detected");
        if (name.title !== (pad?.id ?? "")) name.title = pad?.id ?? "";
        text(element("pad-signal"), inputs.length ?
            inputs.map(code => (code[0] === "B" ? "Button " : "Axis ") + code.slice(1)).join(" + ") :
            pad ? "Waiting for input" : "No input");
        testButton.disabled = defaults.disabled = !pad;
        grid.hidden = !pad || !!test;

        if (!pad) {
            text(help, message || notice || "Press a button on each controller to make it available here.");
            return;
        }
        const map = profile(pad);
        if (test) return runTest(test, map, inputs);
        if (capture && active?.pressed.length === 1) {
            bind(map, capture, active.pressed[0]);
            store(map);
        }
        text(help, capture ? `Press a control for ${labels[capture]}. Select the same slot again to cancel.` :
            notice || "Press a control to test it. Select a slot to reassign it. Changes are saved on this device.");
        for (const [name, button] of buttons) {

            button.classList.toggle("held", map[name].some(code => inputs.includes(code)));
            const selected = String(name === capture);
            if (button.getAttribute("aria-pressed") !== selected) button.setAttribute("aria-pressed", selected);
            text(button.lastChild!, name === capture ? "Press…" : map[name].join(" / ") || "Assign");
        }
    }

    function update() {
        cancelAnimationFrame(frame);
        if (host.signal.aborted) return;
        let pads: Gamepad[] = [], message = "";
        try {
            if (!navigator.getGamepads) message = window.isSecureContext ? "This browser has no gamepad support." :
                "Use HTTPS, localhost or the offline build to access gamepads.";
            else pads = Array.from(navigator.getGamepads()).filter((pad): pad is Gamepad => !!pad?.connected);
        } catch { message = "Gamepad access is blocked by the browser."; }
        const counts = new Map<string, number>();
        const reports = pads.map(pad => {
            const profile = profileId(pad);
            const slot = (counts.get(profile) ?? 0) + 1;
            counts.set(profile, slot);
            // Identical devices can occupy different ports but share a mapping.
            const id = profile + "|" + slot;
            const inputs = readInputs(pad);
            const last = previous.get(id) ?? [];
            return { pad, id, inputs, pressed: inputs.filter(c => !last.includes(c)) };
        });
        previous = new Map(reports.map(r => [r.id, r.inputs]));
        ports = assignPorts(reports.map(r => r.id), desired, ports);
        const selected = ports.map(id => reports.find(r => r.id === id));
        const next = selected[player];
        if (next?.id !== active?.id || next?.pad.index !== active?.pad.index) {
            capture = undefined;
            if (test) {
                showTest();
                notice = "Controller disconnected. The test ended without saving.";
            }
        }
        active = next;
        if (active?.pressed.length) notice = "";
        if (status) {
            const names = selected.map((r, i) => r ? "P" + (i + 1) : "").filter(Boolean);
            text(status, "Gamepad: " + (names.join(" + ") || (message ? "Unavailable" : "Not connected")));
            status.classList.toggle("connected", !!names.length);
        }
        if (dialog?.open) monitor(reports, message);
        const focused = document.hasFocus();
        selected.forEach((r, i) => {
            const mask = r ? maskFor(profile(r.pad), r.inputs) : 0;
            if (r && !mask) blocked.delete(r.id);
            const play = focused && !dialog?.open && r && !blocked.has(r.id);
            host.output(i, play ? mask : 0);
        });
        if (focused && (pads.length || dialog?.open)) frame = requestAnimationFrame(update);
    }

    function close() {
        if (test) showTest();
        capture = undefined;
        for (const id of previous.keys()) blocked.add(id);
        update();
        if (resumeAfter && document.hasFocus()) host.resume();
        resumeAfter = false;
    }

    function blur() {
        cancelAnimationFrame(frame);
        resumeAfter = false;
        if (test) showTest();
        capture = undefined;
        previous.clear();
        host.output(0, 0);
        host.output(1, 0);
    }

    window.addEventListener("blur", blur, { signal: host.signal });
    for (const event of ["focus", "gamepadconnected", "gamepaddisconnected"]) {
        window.addEventListener(event, update, { signal: host.signal });
    }
    host.signal.addEventListener("abort", () => {
        blur();
        if (dialog) {
            dialog.onclose = null;
            dialog.close();
            grid.replaceChildren();
        }
    }, { once: true });
    update();
    // The embeddable player can run without the handheld controls.
    if (!dialog) return;
    for (const name of controls) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.bind = name;
        button.append(labels[name], document.createElement("small"));
        button.onclick = () => {
            capture = capture === name ? undefined : name;
            update();
        };
        buttons.set(name, button);
        grid.append(button);
    }
    port.onchange = () => {
        player = Number(port.value);
        capture = undefined;
        notice = "";
        update();
    };
    select.onchange = () => {
        const other = 1 - player;
        if (select.value && select.value === desired[other]) {
            desired[other] = desired[player];
            save("pad" + other, desired[other]);
        }
        desired[player] = select.value;
        save("pad" + player, desired[player]);
        capture = undefined;
        notice = "";
        update();
    };
    defaults.onclick = () => { store(); update(); };
    testButton.onclick = () => {
        if (!active) return;
        showTest(new ButtonTest(active.inputs));
        update();
    };
    element("test-back").onclick = () => { test?.back(); update(); };
    element("test-skip").onclick = () => { test?.skip(); update(); };
    element("test-cancel").onclick = () => { showTest(); update(); };
    apply.onclick = () => {
        const map = active && test?.mapping(profile(active.pad));
        if (!map) return;
        store(map);
        showTest();
        update();
    };
    element("pad-setup").onclick = () => {
        notice = "";
        resumeAfter = host.running();
        if (resumeAfter) host.suspend();
        dialog.showModal();
        update();
    };
    element("pad-done").onclick = () => dialog.close();
    dialog.onclose = close;
    dialog.onkeydown = event => event.stopPropagation();
}
