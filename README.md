# Cortex

One command to create a repo on your Gitea server, write a smart commit message, and push.

```bash
npm i -g cortex-git
cd my-project
ctx push
```

`cortex` and its short alias `ctx` are the same command.

## What `ctx push` does

1. Initialises git in the folder if needed (and adds a sensible `.gitignore`)
2. Asks for a repo name — leave it blank to use the folder name + a random suffix
3. Creates the repo on the server (public by default, `--private` for private)
4. Scans your changes and generates a commit message, e.g.
   - `feat(components): add Card.jsx, update Button.jsx`
   - `chore(deps): add axios`
   - `docs: update README.md`
   - `refactor(components): rename ProfileCard.jsx → UserCard.jsx`
5. Commits and pushes, then prints the repo URL

Run it again later to commit and push new changes.

## Commands

| Command | Description |
|---|---|
| `ctx push [name]` | create repo (if needed), commit everything, push |
| `ctx rename [new-name]` | rename this folder's repo on the server and update `origin` |
| `ctx msg` | stage all changes and preview the generated commit message |
| `ctx scan` | show git installs, config, CLI logins (gh / glab / tea), SSH keys and the git servers your local projects use |
| `ctx setup` | one-time login (runs automatically on first push) |
| `ctx whoami` | show the logged-in account |
| `ctx update` | show installed vs latest version and install the latest (alias `ctx upgrade`, `--check` to only check) |

### Push options

| Option | |
|---|---|
| `-m, --message <msg>` | your own commit message |
| `-y, --yes` | use the generated message without asking |
| `-d, --desc <text>` | repo description (new repos) |
| `-o, --org <name>` | create the repo under an organization |
| `-b, --branch <name>` | branch for new repos (default `main`) |
| `--private` | create a private repo (default public) |

## Setup and server

On first run Cortex scans your system, asks for your Gitea server URL, uses the git login already saved for that server (or asks for your username and password), and creates a personal access token stored in `~/.config/cortex/config.json` (readable only by you).

To switch to a different Gitea server later:

```bash
export CORTEX_URL=https://git.example.com
ctx setup
```

## Requirements

- Node.js 18+
- git
- A Gitea server account

## License

MIT
