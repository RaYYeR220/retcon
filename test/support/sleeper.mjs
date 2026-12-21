// A tiny worker for the supervisor tests: logs a line every 100 ms and exits 0 after N lines (default 20).
const lines = Number(process.argv[2] ?? 20);
let n = 0;
const timer = setInterval(() => {
  n += 1;
  console.log(`tick ${n} pid ${process.pid}`);
  if (n >= lines) {
    clearInterval(timer);
    process.exit(0);
  }
}, 100);
