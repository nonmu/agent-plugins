# agent-plugins

[English](README.md) | 日本語

`nonmu`は、私がClaude CodeやCodexなどで日々の作業に使っているプラグインです。

## インストール

同梱スクリプトの実行にはNode.js 24以上が必要です。利用するツールに合わせて次のコマンドを実行してください。

### Codex

```sh
codex plugin marketplace add nonmu/agent-plugins
codex plugin add nonmu@nonmu
```

### Claude Code

```sh
claude plugin marketplace add nonmu/agent-plugins
claude plugin install nonmu@nonmu
```

### Antigravity CLI

```sh
gh repo clone nonmu/agent-plugins
cd agent-plugins
agy plugin install .
```

## 会話履歴の保存と送信

[recall](skills/recall/README.md)は取り込んだ会話履歴を端末内に保存します。要約するときは会話の抜粋を選択したエージェントに送信します。自動取り込みと自動要約はどちらも既定でオフです。

## 出典

[k16shikano](https://gist.github.com/k16shikano/fd287c3133457c4fd8f5601d34aa817d)さんの[japanese-tech-writing](skills/japanese-tech-writing/UPSTREAM.md)を[Unlicense](skills/japanese-tech-writing/LICENSE)に基づき、原文のまま同梱しています。
