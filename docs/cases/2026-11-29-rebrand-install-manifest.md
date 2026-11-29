# 重命名后的安装清单

Amadeus 0.8.9 的重命名提交 `295da93` 在 Windows CI 上触发了安装清单校验失败。`node scripts/release-manifest.mjs --verify-ref 295da93` 报告 62 个哈希不符，`node scripts/release-manifest.mjs --verify-ref 295da93^` 报告 0 个问题。

改名提交修改了 62 个跟踪文件，安装清单仍记录上一提交的 SHA-256。CI 从待测提交读取清单，再计算同一提交的 Git blob 哈希。安装包解压后也会用包内的清单校验文件，因此带着旧清单打包会使安装校验失败。

先提交源码和文档变更，再运行 `node scripts/release-manifest.mjs`，把生成的 `release/install-manifest.json` 纳入提交。用 `node scripts/test-release-manifest.mjs` 和 `node scripts/test-release-manifest-verify.mjs` 验证提交的清单和解压目录校验。修复随提交生效，无需重启服务。若回滚改名，从回滚后的提交重新生成清单。
