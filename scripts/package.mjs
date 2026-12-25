/*
 * Packages a built Valenced JS plugin into the repository pool:
 *   dist/pool/<id>@<version>.zip  (contains manifest.json + index.js)
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strToU8, zipSync } from 'fflate'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pluginDir = join(root, 'plugins', 'quest-completer')
const manifestText = readFileSync(join(pluginDir, 'manifest.json'), 'utf8')
const manifest = JSON.parse(manifestText)
const scriptPath = join(pluginDir, 'build', 'js', 'index.js')

let script
try {
	script = readFileSync(scriptPath)
} catch {
	console.error(
		`Missing ${scriptPath}. Run "bun run build quest-completer" first.`,
	)
	process.exit(1)
}

const deps = manifest.dependencies ?? {}
for (const id of ['valenced.api', 'discord']) {
	if (!(id in deps)) {
		console.error(`manifest.json must declare the "${id}" dependency`)
		process.exit(1)
	}
}

const zip = zipSync(
	{
		'manifest.json': strToU8(manifestText),
		'index.js': new Uint8Array(script),
	},
	{ level: 9 },
)

const poolDir = join(root, 'dist', 'pool')
mkdirSync(poolDir, { recursive: true })
const outFile = join(poolDir, `${manifest.id}@${manifest.version}.zip`)
writeFileSync(outFile, zip)
console.log(
	`✓ Packaged ${manifest.id}@${manifest.version} -> ${outFile} (${zip.length} bytes)`,
)
