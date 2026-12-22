# 构建交付

修改应用实现后运行受影响平台的构建脚本并验证产物。Windows 使用 scripts/rebuild-windows-unpacked.ps1，Linux 使用 scripts/rebuild-linux-unpacked.sh。脚本仅生成解包版，保留已有的 config.yaml，并为运行中的版本保留单独的输出路径。交付时附上脚本输出的可执行文件路径。项目维护说明见 [.agents/skills/agent-relay-term/SKILL.md](.agents/skills/agent-relay-term/SKILL.md)。
