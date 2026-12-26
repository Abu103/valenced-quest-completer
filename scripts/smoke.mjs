/*
 * Headless smoke test for the built Valenced bundle.
 * Loads the bundle against stub globals, starts and stops the plugin,
 * and checks the expected shape. Run after `bun run build`.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const code = readFileSync(
	join(root, 'plugins', 'quest-completer', 'build', 'js', 'index.js'),
	'utf8',
)

const componentStub = () => null
const design = new Proxy(
	{},
	{
		get() {
			const component = componentStub
			component.TrailingText = componentStub
			return component
		},
	},
)

const noop = () => {}
const unsubscribe = () => noop

	const sandbox = {
	globalThis: null,
	plugin: options => options,
	valenced: {
		react: {
			React: {
				useState: initial => [initial, noop],
				useEffect: noop,
				useMemo: fn => fn(),
				useCallback: fn => fn,
			},
			ReactNative: {
				ScrollView: componentStub,
				AppState: { currentState: 'active' },
			},
			ReactJSXRuntime: { jsx: noop, jsxs: noop, Fragment: 'Fragment' },
		},
		components: { Page: componentStub },
		jsonStorage: {
			getJsonStorage: () => ({
				cache: {},
				get: async () => ({}),
				set: async () => {},
			}),
			pluginStoragePathFor: (_id, file) => file || 'storage.json',
			JsonStorageUpdateMode: { Merge: 0, Replace: 1, Load: 2 },
		},
		externals: {
			ReactNativeClipboard: { Clipboard: { setString: noop } },
		},
		discord: {
			actions: {
				ToastActionCreators: { open: noop },
				ActionSheetActionCreators: {
					openLazy: noop,
					hideActionSheet: noop,
				},
			},
			design: { Design: design },
			common: {
				flux: { Dispatcher: { dispatch: noop } },
			},
			flux: {
				getStore: (_name, callback) => {
					try {
						callback({})
					} catch {}
					return unsubscribe
				},
				withStoreName: () => () => false,
				onAnyFluxEventDispatched: () => unsubscribe,
			},
		},
		modules: {
			finders: {
				getModules: () => unsubscribe,
				lookupModule: () => [undefined, undefined],
				filters: { withProps: () => () => false },
			},
			native: {
				callNativeMethodSync: () => 'unhooked: smoke stub',
				callNativeMethod: async () => 'unhooked: smoke stub',
				getBridgeInfo: () => ({ name: 'stub', version: 1 }),
			},
		},
	},
	console,
	setTimeout,
	clearTimeout,
	setInterval,
	clearInterval,
	Date,
	Map,
	Set,
	Promise,
	Error,
	JSON,
	Math,
	Number,
	String,
	Object,
	Array,
}
sandbox.globalThis = sandbox

const result = vm.runInNewContext(`result = ${code}`, sandbox)
if (!result || typeof result !== 'object') {
	console.error('Bundle did not evaluate to an exports object')
	process.exit(1)
}
if (typeof result.default !== 'object' || !result.default) {
	console.error('Bundle default export is missing')
	process.exit(1)
}
if (typeof result.default.start !== 'function') {
	console.error('default export has no start()')
	process.exit(1)
}
if (typeof result.default.SettingsComponent !== 'function') {
	console.error('default export has no SettingsComponent')
	process.exit(1)
}

const errors = []
let cleanup = null
const cache = { ...result.default.jsonStorage.default }
const api = {
	jsonStorage: {
		cache,
		get: async () => cache,
		set: async patch => Object.assign(cache, patch),
		use: () => cache,
	},
	logger: { log: noop, warn: noop, error: noop },
	plugin: {
		manifest: { version: '1.0.0' },
		reportError: error => errors.push(error),
	},
}

result.default.start({
	cleanup: fn => {
		cleanup = fn
	},
	...api,
})

if (errors.length) {
	console.error('start() reported errors:', errors)
	process.exit(1)
}
if (typeof cleanup !== 'function') {
	console.error('start() did not register a cleanup callback')
	process.exit(1)
}
cleanup()

console.log('✓ Bundle evaluates, exposes plugin default, starts and stops cleanly')
