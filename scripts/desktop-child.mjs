// Windows does not deliver POSIX termination signals to our Node children.
// Translate the desktop parent's private IPC message into a local event.
if (process.channel) {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (!process.emit("SIGTERM")) process.exit(0);
  };
  process.on("message", (message) => {
    if (message === "STOP") stop();
  });
  process.on("disconnect", stop);
  process.channel.unref();
}
