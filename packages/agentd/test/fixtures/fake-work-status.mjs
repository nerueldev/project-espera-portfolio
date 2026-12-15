// Mirror fake-work-status.sh without requiring a POSIX shell or executable bits.
switch (process.argv[2]) {
  case 'claude':
  case 'codex':
    process.argv.splice(2, 1, process.argv[2] === 'claude' ? 'auth' : 'login', 'status');
    await import('./fake-cli.mjs');
    break;
  case 'agy':
    console.log('Please sign in');
    process.exitCode = 1;
    break;
  case 'gh':
    console.error('You are not logged into any GitHub hosts. To log in, run: gh auth login');
    process.exitCode = 1;
    break;
  default:
    process.exitCode = 64;
}
