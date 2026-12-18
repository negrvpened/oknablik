// Таблицы CRM. Заявки с сайта остаются в website_requests: к ней только добавляются столбцы.

export async function migrateCrm(pool) {
  await pool.query(`
    ALTER TABLE website_requests
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'new',
      ADD COLUMN IF NOT EXISTS stage_reached SMALLINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS manager TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS measure_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS called_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS ordered_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS lost_reason TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS phone_norm TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS track JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  `);
  await pool.query(`UPDATE website_requests SET phone_norm = right(regexp_replace(phone, '\\D', '', 'g'), 10) WHERE phone_norm = ''`);
  await pool.query("CREATE INDEX IF NOT EXISTS website_requests_created_idx ON website_requests (created_at)");
  await pool.query("CREATE INDEX IF NOT EXISTS website_requests_phone_idx ON website_requests (phone_norm)");
  await pool.query("CREATE INDEX IF NOT EXISTS website_requests_status_idx ON website_requests (status)");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS lead_events (
      id BIGSERIAL PRIMARY KEY,
      lead_id BIGINT NOT NULL REFERENCES website_requests(id) ON DELETE CASCADE,
      at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      user_name TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT ''
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS lead_events_lead_idx ON lead_events (lead_id, at)");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_orders (
      id BIGSERIAL PRIMARY KEY,
      lead_id BIGINT REFERENCES website_requests(id) ON DELETE SET NULL,
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      total NUMERIC(12,2) NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_schedule (
      id BIGSERIAL PRIMARY KEY,
      order_id BIGINT NOT NULL REFERENCES crm_orders(id) ON DELETE CASCADE,
      due_date DATE NOT NULL,
      amount NUMERIC(12,2) NOT NULL
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS crm_schedule_order_idx ON crm_schedule (order_id)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_payments (
      id BIGSERIAL PRIMARY KEY,
      order_id BIGINT NOT NULL REFERENCES crm_orders(id) ON DELETE CASCADE,
      paid_at DATE NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      user_name TEXT NOT NULL DEFAULT '',
      is_prepay BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query("ALTER TABLE crm_payments ADD COLUMN IF NOT EXISTS is_prepay BOOLEAN NOT NULL DEFAULT FALSE");
  await pool.query("CREATE INDEX IF NOT EXISTS crm_payments_order_idx ON crm_payments (order_id)");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS metrika_daily (
      date DATE PRIMARY KEY,
      visits INTEGER NOT NULL DEFAULT 0,
      users INTEGER NOT NULL DEFAULT 0,
      pageviews INTEGER NOT NULL DEFAULT 0
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS metrika_sources (
      date DATE NOT NULL,
      source_id TEXT NOT NULL,
      source_name TEXT NOT NULL DEFAULT '',
      visits INTEGER NOT NULL DEFAULT 0,
      users INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, source_id)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_kv (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL DEFAULT '{}'::jsonb
    )`);
}
