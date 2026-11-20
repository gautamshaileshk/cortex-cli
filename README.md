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
| `ctx whoami` | show the active account |
| `ctx accounts` | list your accounts (`*` = active) |
| `ctx account add` | log in to another account or server (alias `ctx login`) |
| `ctx switch [number\|name]` | switch the active account (asks if not given) |
| `ctx account remove [number\|name]` | remove an account from cortex (alias `ctx logout`) |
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

### Multiple accounts

```bash
ctx account add      # server URL, username, password, name/email for commits
ctx accounts         # * 1. you@git.company.com
                     #   2. side-project@git.example.com
ctx switch 2         # or: ctx switch side-project
ctx push             # creates the repo, commits and pushes as the active account
```

Each account gets its own access token. Pushes always authenticate with the active account's token (not whatever login your keychain holds), and commits use the name/email you chose for that account.

To point the active setup at a different Gitea server:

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
