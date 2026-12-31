<img src="docs/img/fi.png" width="72" alt="φ">

# fi

A terminal for working with agents. Small, black and white, for macOS.

[Español](README.md) · status: experimental (0.0.1) · the interface and the guide are in Spanish

![Opening a project, talking to another agent, answering from the desk and comparing two attempts](docs/img/fi.gif)

At rest you only see the terminal and a one-line footer. Everything else comes up in a strip at the bottom when
you ask for it, and goes away.

- **All your agents in one place.** `⌘U` opens the desk: who needs you, who finished, what they said. Answer right
  there, without going to their terminal.
- **Talk to any of them.** Hold right `⌘` and say, in Spanish, “tell Facturas to run the tests”. You see who it goes to
  and what it says; `↵` sends it. Transcribed on your Mac (macOS 26).
- **One task, several attempts.** Claude and Codex work on it at once, each in its own copy of the project. fi runs your
  tests, compares them, and leaves the command to merge your pick typed, not sent.
- **Resume any day's work.** Type in `⌘P` a word from a past Claude or Codex conversation and go back to it, in its
  folder.
- **Starts informed.** Opening an agent in a project has it read your notes and tell you what happened, what is
  waiting on you, and what it suggests.
- **Build → verify → fix.** `fi-bucle` runs the agent, then your tests, and hands the failure back until they pass
  or it runs out of rounds.
- **Your agents, their own CLI.** Claude Code, Codex, Grok, Gemini or yours, with their normal permissions. fi never
  approves a permission for you and never runs anything on its own.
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

The app is neither signed nor notarized. It is Electron: [Ghostty](https://ghostty.org), being native, is lighter and
paints faster. For development: `npm run dev`.

The look owes a lot to [fx](https://fx.sh), by Vercel Labs. fi is not affiliated with Vercel, Anthropic or OpenAI.

[Apache-2.0](LICENSE)
