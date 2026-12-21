export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS warehouses (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS operators (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS skus (
  id uuid PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES clients(id),
  code text NOT NULL UNIQUE,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS locations (
  id uuid PRIMARY KEY,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('receiving', 'storage'))
);

CREATE TABLE IF NOT EXISTS inbound_shipments (
  id uuid PRIMARY KEY,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  client_id uuid NOT NULL REFERENCES clients(id),
  sku_id uuid NOT NULL REFERENCES skus(id),
  receiving_location_id uuid NOT NULL REFERENCES locations(id),
  target_location_id uuid NOT NULL REFERENCES locations(id),
  code text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('prepared', 'received', 'putaway_complete')),
  expected_qty integer NOT NULL CHECK (expected_qty > 0),
  received_qty integer CHECK (received_qty IS NULL OR received_qty > 0)
);

CREATE TABLE IF NOT EXISTS stock_balances (
  sku_id uuid NOT NULL REFERENCES skus(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  qty integer NOT NULL CHECK (qty >= 0),
  PRIMARY KEY (sku_id, location_id)
);

CREATE TABLE IF NOT EXISTS operations (
  id uuid PRIMARY KEY,
  command_id text NOT NULL UNIQUE,
  type text NOT NULL CHECK (type IN ('receive', 'putaway')),
  shipment_id uuid NOT NULL REFERENCES inbound_shipments(id),
  sku_id uuid NOT NULL REFERENCES skus(id),
  qty integer NOT NULL CHECK (qty > 0),
  from_location_id uuid REFERENCES locations(id),
  to_location_id uuid REFERENCES locations(id),
  operator_id uuid NOT NULL REFERENCES operators(id),
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;
