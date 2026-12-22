// A host without a terminal — `pi --mode rpc`, e.g. a bridge daemon — reports
// `hasUI: true` but exposes no theme on its UI context. `showRecap` used to
// dereference that theme, and the `session_start` path calls it from a timer,
// so the throw was uncaught and ended the process: one bridge restart could
// kill the daemon for good, with the pending prompt never answered.
import assert from "node:assert/strict";
import test from "node:test";
import { showRecap } from "../index.ts";

function headlessCtx() {
	const calls = [];
	return {
		calls,
		ctx: {
			hasUI: true,
			ui: {
				// No `theme`: the RPC UI context omits it.
				setWidget: (key, content, options) => calls.push({ key, content, options }),
				setStatus: () => {},
			},
		},
	};
}

function themedCtx() {
	const calls = [];
	const theme = { fg: (_color, text) => text, bold: (text) => text };
	return {
		calls,
		ctx: {
			hasUI: true,
			ui: {
				theme,
				setWidget(key, content, options) {
					calls.push({ key, content, options });
					// Pi runs the factory on its next render. Run it right away here so
					// showRecap continues past its TUI read.
					if (typeof content === "function") content({ mode: "regular", children: [] });
				},
				setStatus: () => {},
			},
		},
	};
}

test("showRecap neither throws nor draws when the host has no theme", () => {
	const { ctx, calls } = headlessCtx();
	assert.doesNotThrow(() => showRecap(ctx, "Back to the bridge integration."));
	assert.equal(calls.length, 0);
});

test("showRecap still draws the recap when a theme is present", () => {
	const { ctx, calls } = themedCtx();
	assert.doesNotThrow(() => showRecap(ctx, "Back to the bridge integration."));
	assert.ok(calls.length > 0);
});
