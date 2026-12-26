/*
 * Packages built Valenced plugins into the repository pool:
 *   dist/pool/<id>@<version>.zip  (manifest.json + index.js + plugin.jar when built)
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strToU8, zipSync } from 'fflate'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pluginsDir = join(root, 'plugins')
const poolDir = join(root, 'dist', 'pool')
mkdirSync(poolDir, { recursive: true })

let packaged = 0
for (const name of readdirSync(pluginsDir).sort()) {
	const pluginDir = join(pluginsDir, name)
	const manifestPath = join(pluginDir, 'manifest.json')
	if (!existsSync(manifestPath)) continue
	const manifestText = readFileSync(manifestPath, 'utf8')
	const manifest = JSON.parse(manifestText)
	const deps = manifest.dependencies ?? {}
	for (const id of ['valenced.api', 'discord']) {
		if (!(id in deps)) {
			console.error(`${name}: manifest.json must declare the "${id}" dependency`)
			process.exit(1)
		}
	}
	const files = { 'manifest.json': strToU8(manifestText) }
	const scriptPath = join(pluginDir, 'build', 'js', 'index.js')
	if (manifest.dist?.script) {
		if (!existsSync(scriptPath)) {
			console.warn(`! ${name}: missing ${scriptPath}; run "bun run build ${name}" first`)
			continue
		}
		files['index.js'] = new Uint8Array(readFileSync(scriptPath))
	}
	const jarPath = join(pluginDir, 'build', 'outputs', 'plugin', 'plugin.jar')
	if (manifest.dist?.android) {
		if (existsSync(jarPath)) {
			files['plugin.jar'] = new Uint8Array(readFileSync(jarPath))
		} else {
			console.warn(
				`! ${name}: plugin.jar not built; skipping package (native plugin needs the Android build)`,
			)
			continue
		}
	}
	const zip = zipSync(files, { level: 9 })
	const outFile = join(poolDir, `${manifest.id}@${manifest.version}.zip`)
	writeFileSync(outFile, zip)
	packaged++
	console.log(
		`✓ Packaged ${manifest.id}@${manifest.version} -> ${outFile} (${zip.length} bytes)`,
	)
}
if (packaged === 0) {
	console.warn(
		'Nothing packaged: native plugin.jar artifacts are not built here. Use the Android build (Gradle or CI) to create installable ZIPs.',
	)
}
