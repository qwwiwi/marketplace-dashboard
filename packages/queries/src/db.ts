// Database handle of the query layer. REST and MCP connect as mpdash_read (read-only session,
// statement_timeout 5s); the web backend and the key CLI connect as mpdash_app.
import postgres from 'postgres';

export type Sql = postgres.Sql;
export type Db = postgres.Sql | postgres.TransactionSql;

export interface DbOptions {
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
  max?: number;
  applicationName?: string;
}

/** Opens a pool. postgres.js errors may hold connection details: callers never log them. */
export function connect(o: DbOptions): Sql {
  return postgres({
    host: o.host,
    port: o.port,
    database: o.database,
    username: o.user,
    password: o.password,
    max: o.max ?? 5,
    idle_timeout: 60,
    connect_timeout: 10,
    onnotice: () => {},
    connection: { application_name: o.applicationName ?? 'mpdash-queries' },
  });
}
