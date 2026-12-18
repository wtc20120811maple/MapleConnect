import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const windowsRoot = path.resolve(here, '../..')

if (process.platform !== 'win32') {
  console.log('renderer smoke test skipped: this project targets Windows/Electron only')
  process.exit(0)
}

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fengli-renderer-smoke-'))
fs.copyFileSync(path.join(here, 'main.cjs'), path.join(outDir, 'main.cjs'))
fs.copyFileSync(path.join(here, 'index.html'), path.join(outDir, 'index.html'))

const esbuild = path.join(windowsRoot, 'node_modules', 'esbuild', 'bin', 'esbuild')
const build = spawnSync(
  process.execPath,
  [
    esbuild,
    path.join(here, 'harness.js'),
    '--bundle',
    '--format=iife',
    '--platform=browser',
    '--alias:@shared=' + path.join(windowsRoot, 'src', 'shared'),
    '--outfile=' + path.join(outDir, 'bundle.js')
  ],
  { cwd: windowsRoot, encoding: 'utf8' }
)
if (build.status !== 0) {
  console.error(build.stdout)
  console.error(build.stderr)
  console.error('renderer smoke test: bundle failed, temp dir=' + path.basename(outDir))
  process.exit(1)
}

const electron = path.join(windowsRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
if (!fs.existsSync(electron)) {
  console.error('renderer smoke test: electron.exe not found, run npm install first')
  process.exit(1)
}

// 某些 IDE/终端会注入 ELECTRON_RUN_AS_NODE=1，务必移除，否则 Electron 会以 Node 模式启动而直接退出
const electronEnv = { ...process.env }
delete electronEnv.ELECTRON_RUN_AS_NODE
const run = spawnSync(electron, ['--no-sandbox', '--disable-gpu-sandbox', path.join(outDir, 'main.cjs')], {
  cwd: windowsRoot,
  stdio: 'inherit',
  timeout: 60000,
  env: electronEnv
})

const resultPath = path.join(outDir, 'result.json')
if (!fs.existsSync(resultPath)) {
  console.error('renderer smoke test: no result.json (electron status=' + run.status + ', temp dir=' + path.basename(outDir) + ')')
  process.exit(1)
}
const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'))
if (result.ok) {
  console.log('renderer smoke test passed: H.264 WebCodecs decode + WebGL render OK')
  try {
    fs.rmSync(outDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  process.exit(0)
}
console.error('renderer smoke test FAILED: ' + JSON.stringify(result, null, 2))
console.error('temp dir kept for debugging: ' + path.basename(outDir))
process.exit(1)
