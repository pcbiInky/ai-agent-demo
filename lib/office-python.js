function officePythonArgs(workerPath) {
  const windows = process.platform === "win32";
  const configured = process.env.OFFICE_PYTHON;
  return {
    command: configured || (windows ? "python" : "python3"),
    args: ["-X", "utf8", "-u", workerPath],
  };
}

module.exports = { officePythonArgs };
