
function help() {
  console.log(`${c.bold('4bgit')} ${VERSION} — create repo + commit + push to ${DEFAULT_URL}

${c.bold('Usage')}
  4bgit push [repo-name] [options]   create repo (if needed), commit everything, push
  4bgit setup                        one-time login (runs automatically on first push)
  4bgit whoami                       show the logged-in account

${c.bold('Push options')}
  -m, --message <msg>   commit message (default: "Initial commit" / "Update <date>")
  -d, --desc <text>     repo description (new repos only)
  -o, --org <name>      create the repo under an organization/team
  -b, --branch <name>   branch for new repos (default: main)
      --public          make a new repo public (default: private)

${c.bold('Examples')}
  cd ~/Desktop/my-app && 4bgit push            repo named "my-app"
  4bgit push card-scanner -m "first version"
  4bgit push -m "fix login bug"               later updates: commit + push
`);
}

// ---------------------------------------------------------------- main
async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        message: { type: 'string', short: 'm' },
        desc: { type: 'string', short: 'd' },
        org: { type: 'string', short: 'o' },
        branch: { type: 'string', short: 'b' },
        public: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (e) {
    die(e.message);
  }
  const { values: opts, positionals } = parsed;
  if (opts.version) return console.log(VERSION);
  const [cmd, ...rest] = positionals;
  if (opts.help || !cmd || cmd === 'help') return help();
  if (cmd === 'setup') return void (await setup());
  if (cmd === 'whoami') return whoami();
  if (cmd === 'push') return push(rest[0], opts);
  die(`unknown command '${cmd}' — run: 4bgit help`);
}

main().catch((e) => {
  if (e instanceof CliError) {
    console.error(`\n  ${c.red('✗')} ${e.message}\n`);
    process.exit(1);
  }
  throw e;
});
