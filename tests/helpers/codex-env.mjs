// A test child's Codex home and Codex database folder, both inside the test home, so setup never starts the person's
// Codex on their own state database (#2559). An empty Codex home still gets a database folder of its own.
export const codexHomes = (codexHome, sqliteHome = codexHome) => ({ CODEX_HOME: codexHome, CODEX_SQLITE_HOME: sqliteHome })
