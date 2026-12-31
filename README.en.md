<img src="docs/img/fi.png" width="72" alt="φ">

# fi

A terminal for working with agents. Small, black and white, for macOS.

[Español](README.md) · status: experimental (0.0.1) · the interface and the guide are in Spanish

![Three panes: code, a server, and a loop that fails and then passes](docs/img/paneles.png)

At rest you only see the terminal and a one-line footer. Everything else comes up in a strip at the bottom when
you ask for it, and goes away.

- **Runs your agents through their own CLI.** Claude Code, Codex, Grok, Gemini or yours, with their normal permissions.
- **Knows who needs you.** The footer says whether an agent is working or waiting, macOS notifies you, and `⌘U`
  takes you there.
- **Starts informed.** Opening an agent in a project has it read your notes and tell you what happened, what is
  waiting on you, and what it suggests.
- **Build → verify → fix.** `fi-bucle` runs the agent, then your tests, and hands the failure back until they pass
  or it runs out of rounds.
- **Types what you dictate.** Hold right `⌘`, speak, release. Transcribed on your Mac (macOS 26); it never presses
  Enter for you.
- **Read-only routines.** An agent checks something every so often and leaves what needs a decision in your inbox.
- **Never runs anything on its own.** After a restart each terminal is back in its folder with its command typed,
  not sent.
- **Terminals outlive the window.** They live in a separate process: close fi and your agents keep going.

## Install

Built from source for now. Needs macOS 14+ on Apple Silicon and Node 22.12+.

```sh
git clone https://github.com/Cespial/fi.git
cd fi
npm ci
npm run package:dir
cp -R dist/mac-arm64/fi.app /Applications/
```

The app is neither signed nor notarized. For development: `npm run dev`.

The look owes a lot to [fx](https://fx.sh), by Vercel Labs. fi is not affiliated with Vercel, Anthropic or OpenAI.

[Apache-2.0](LICENSE)
