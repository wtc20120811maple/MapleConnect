import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const distDir = path.join(root, 'dist')

// 移除 electron-builder 生成的含本机绝对路径调试文件（如 builder-debug.yml）
for (const name of ['builder-debug.yml', 'builder-effective-config.yaml']) {
  const target = path.join(distDir, name)
  if (fs.existsSync(target)) {
    fs.rmSync(target, { force: true })
  }
}
