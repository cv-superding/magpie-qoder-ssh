// 完整本地套件：Node 行为测试 + Python 真实临时文件/回环网关测试。
import { readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
const dir = fileURLToPath(new URL("./", import.meta.url))
const files = readdirSync(dir).filter(f => f.endsWith(".test.mjs")).map(f => fileURLToPath(new URL(f, import.meta.url)))
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }
const python = env.QODER_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3")
env.QODER_TEST_PYTHON = python
const node = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit", env })
if (node.error || node.status !== 0) process.exit(node.status || 1)
const py = spawnSync(python, ["-m", "unittest", "discover", "-s", dir, "-p", "test_*.py", "-v"], { stdio: "inherit", env })
if (py.error) console.error("Python 测试未启动，请设置 QODER_TEST_PYTHON 为 Python 3 路径。")
process.exit(py.status || (py.error ? 1 : 0))
