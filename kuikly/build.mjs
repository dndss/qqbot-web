import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { delimiter, resolve } from 'node:path'
import { minify } from 'terser'

// Use the Kotlin/JS IR compiler distributed by JetBrains. Both the page and
// Tencent's H5 renderer are linked into one self-hosted, offline runtime.
const kotlin = '2.1.21'
const kuikly = '2.33.1-' + kotlin
const tencent = 'https://mirrors.tencent.com/nexus/repository/maven-tencent/com/tencent/kuikly-open'
const central = 'https://repo.maven.apache.org/maven2/org/jetbrains/kotlin'
const libraries = [
  [central, 'kotlin-stdlib-js', kotlin, '0623852f83cf93a42f542bcbb89a63e5addf7f6c65932b53b372cf650edd7f12'],
  [central, 'kotlin-dom-api-compat', kotlin, '12346796ff1c7b541b987d31d64d2ca3527b4bc2130daea67146805f44810b09'],
  [tencent, 'core-js', kuikly, '2a253dc6c18f169ed9c5012c9b9ca6e97550fd5e3c9a5766b8f85366e8727e49'],
  [tencent, 'core-render-web/base-js', kuikly, '6a6cee80954cd3afb13ec896d8d12add2a4c24a67affb0d53555fd03bfc11958'],
  [tencent, 'core-render-web/h5-js', kuikly, 'a3dedc3d163fa587205a922d84b462f8242f2d8854fd3c9349735c0b39381390'],
]
await mkdir('.cache', { recursive: true })
const paths = await Promise.all(libraries.map(async ([host, artifact, version, sha]) => {
  const name = artifact.split('/').at(-1) + '-' + version + '.klib'
  const file = resolve('.cache', name)
  const cached = await readFile(file).catch(() => null)
  const data = cached ?? await fetch(host + '/' + artifact + '/' + version + '/' + name).then(async response => {
    if (!response.ok) throw new Error(name + ' HTTP ' + response.status)
    return Buffer.from(await response.arrayBuffer())
  })
  if (createHash('sha256').update(data).digest('hex') !== sha) throw new Error('Invalid checksum: ' + name)
  if (!cached) await writeFile(file, data)
  return file
}))
function compile(...args) {
  const result = spawnSync('java', ['-Xmx2g', '-cp', resolve('node_modules/kotlin-compiler/lib/*'),
    'org.jetbrains.kotlin.cli.js.K2JSCompiler', '-libraries', paths.join(delimiter),
    '-ir-output-name', 'workbench', ...args], { stdio: 'inherit', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
const sources = (await readdir('src')).filter(name => name.endsWith('.kt')).sort().map(name => resolve('src', name))
compile('-Xir-produce-klib-file', '-ir-output-dir', resolve('.cache/ir'), ...sources)
compile('-Xir-produce-js', '-Xinclude=' + resolve('.cache/ir/workbench.klib'), '-ir-output-dir', resolve('.cache/js'),
  '-main', 'call', '-module-kind', 'plain', '-Xir-dce')
const code = await readFile('.cache/js/workbench.js', 'utf8')
const output = process.argv.includes('--debug') ? code : (await minify(code, {
  compress: false, mangle: true, format: { comments: false },
})).code
const banner = '/*! KuiklyUI ' + kuikly + ' | Tencent & JetBrains | see kuikly-licenses.txt */'
await writeFile('../public/kuikly.js', banner + '\n' + output + '\n')
console.log('public/kuikly.js', Buffer.byteLength(output), 'bytes')
