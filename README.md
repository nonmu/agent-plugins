# agent-plugins

English | [日本語](README.ja.md)

`nonmu` is the plugin I use for everyday work with Claude Code, Codex, and other coding agents.

## Install

Bundled scripts require Node.js 24+.

**Codex**

```sh
codex plugin marketplace add nonmu/agent-plugins
codex plugin add nonmu@nonmu
```

**Claude Code**

```sh
claude plugin marketplace add nonmu/agent-plugins
claude plugin install nonmu@nonmu
```

**Antigravity CLI**

```sh
gh repo clone nonmu/agent-plugins
cd agent-plugins
agy plugin install .
```

## Privacy

[recall](skills/recall/README.md) stores imported conversations locally. Summarization sends excerpts to the selected agent. Both automatic actions are off by default.

## Credits

[japanese-tech-writing](skills/japanese-tech-writing/UPSTREAM.md) by [k16shikano](https://gist.github.com/k16shikano/fd287c3133457c4fd8f5601d34aa817d) is included unchanged under the [Unlicense](skills/japanese-tech-writing/LICENSE).
