
  step('Commit');
  git(['add', '-A']);
  const hasHead = git(['rev-parse', '--verify', '--quiet', 'HEAD'], { check: false }).code === 0;
  const hasChanges = git(['diff', '--cached', '--quiet'], { check: false }).code !== 0;
  if (hasChanges) {
    const stamp = new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
    const msg = opts.message || (hasHead ? `Update ${stamp}` : 'Initial commit');
    git(['commit', '-m', msg]);
    const files = git(['show', '--stat', '--format=', 'HEAD']).out.split('\n').pop();
    ok(`committed "${msg}"${files ? c.dim(' — ' + files.trim()) : ''}`);
  } else if (!hasHead) {
    die('nothing to commit — the folder is empty');
  } else {
    ok('no new changes to commit');
  }

  step('Push');
  const branch = git(['symbolic-ref', '--short', 'HEAD'], { check: false }).out;
  if (!branch) die('not on a branch (detached HEAD) — checkout a branch first');
  const pushed = git(['push', '-u', 'origin', branch], { check: false, inherit: true });
  if (pushed.code !== 0) {
    die(`push failed — if the server repo already has commits, run "git pull --rebase origin ${branch}" then 4bgit push again`);
  }
  ok(`pushed ${branch}`);
  console.log(`\n  ${c.bold(webUrl)}\n`);
}
