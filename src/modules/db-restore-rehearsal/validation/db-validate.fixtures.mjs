// PHASE 09DBB — test fixtures: a realistic pg_restore --list, a realistic schema script, and the matching rows of the PostgreSQL catalogs.
// They mirror what pg_restore and the system catalogs really print (checked against PostgreSQL 16); they are data, not logic.
export const TOC_TEXT = `;
; Archive created at 2026-12-05 10:00:00 UTC
;     dbname: appdb
;     TOC Entries: 23
;     Compression: gzip
;     Dump Version: 1.15-0
;     Format: CUSTOM
;     Integer: 4 bytes
;     Offset: 8 bytes
;     Dumped from database version: 16.4
;     Dumped by pg_dump version: 16.4
;
;
; Selected TOC Entries:
;
3; 3079 16385 EXTENSION - pgcrypto 
4; 0 0 COMMENT - EXTENSION pgcrypto 
7; 2615 16390 SCHEMA - app src_owner
8; 1247 16395 TYPE public order_status src_owner
9; 1247 16399 DOMAIN public pos_int src_owner
10; 1255 16403 FUNCTION public set_updated() src_owner
11; 1259 16410 TABLE public users src_owner
12; 1259 16409 SEQUENCE public users_id_seq src_owner
13; 0 0 SEQUENCE OWNED BY public users_id_seq src_owner
14; 1259 16420 TABLE public orders src_owner
15; 1259 16430 TABLE app items src_owner
16; 1259 16435 VIEW public v_orders src_owner
17; 1259 16440 MATERIALIZED VIEW public mv_totals src_owner
18; 2604 16450 DEFAULT public users id src_owner
19; 2606 16460 CONSTRAINT public users users_pkey src_owner
20; 2606 16461 CONSTRAINT public users users_email_key src_owner
21; 2606 16462 CONSTRAINT public orders orders_pkey src_owner
22; 2606 16463 FK CONSTRAINT public orders orders_user_fk src_owner
23; 1259 16470 INDEX public idx_orders_user src_owner
24; 2620 16480 TRIGGER public orders trg_orders_updated src_owner
25; 0 0 ACL public TABLE orders src_owner
26; 0 0 ACL - SCHEMA app src_owner
27; 0 0 TABLE DATA public users src_owner
`;

export const SCRIPT_TEXT = `--
-- PostgreSQL database dump
--

SET statement_timeout = 0;
SET standard_conforming_strings = on;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';
CREATE SCHEMA app;
ALTER SCHEMA app OWNER TO src_owner;
CREATE TYPE public.order_status AS ENUM ('new', 'paid');
ALTER TYPE public.order_status OWNER TO src_owner;
CREATE DOMAIN public.pos_int AS integer
	CONSTRAINT pos_int_check CHECK ((VALUE > 0));
ALTER DOMAIN public.pos_int OWNER TO src_owner;
CREATE FUNCTION public.set_updated() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END; $$;
ALTER FUNCTION public.set_updated() OWNER TO src_owner;
CREATE TABLE public.users (
    id integer NOT NULL,
    email text NOT NULL
);
ALTER TABLE public.users OWNER TO src_owner;
CREATE TABLE public.orders (
    id integer NOT NULL,
    user_id integer NOT NULL,
    qty integer,
    status public.order_status,
    CONSTRAINT orders_qty_check CHECK ((qty > 0))
);
ALTER TABLE public.orders OWNER TO src_owner;
CREATE TABLE app.items (
    id integer,
    n public.pos_int
);
CREATE VIEW public.v_orders AS
 SELECT id FROM public.orders;
CREATE MATERIALIZED VIEW public.mv_totals AS
 SELECT count(*) AS c FROM public.orders
  WITH NO DATA;
ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);
ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_user_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;
CREATE INDEX idx_orders_user ON public.orders USING btree (user_id);
CREATE TRIGGER trg_orders_updated BEFORE UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.set_updated();
REVOKE ALL ON TABLE public.orders FROM src_owner;
GRANT SELECT,INSERT ON TABLE public.orders TO src_owner;
GRANT SELECT ON TABLE public.orders TO app_user;
GRANT USAGE ON SCHEMA app TO app_user;
`;

const j = (o) => o;
/** The catalog of a database restored from the fixture above with --no-owner --no-acl by the role "restorer". */
export function catalogRows({ owner = 'restorer', acl = false } = {}) {
  return {
    meta: [j({ serverVersionNum: '160004', currentUser: 'restorer', database: 'bikubuy_restore_0a1b2c3d4e5f', currentUserIsSuper: false })],
    schemas: [{ name: 'public', owner: 'pg_database_owner' }, { name: 'app', owner }],
    relations: [
      { schema: 'public', name: 'users', kind: 'r', owner }, { schema: 'public', name: 'orders', kind: 'r', owner }, { schema: 'app', name: 'items', kind: 'r', owner },
      { schema: 'public', name: 'v_orders', kind: 'v', owner }, { schema: 'public', name: 'mv_totals', kind: 'm', owner }, { schema: 'public', name: 'users_id_seq', kind: 'S', owner },
    ],
    indexes: [
      { schema: 'public', name: 'idx_orders_user', table: 'orders', def: 'CREATE INDEX idx_orders_user ON public.orders USING btree (user_id)', constraintBacked: false },
      { schema: 'public', name: 'users_pkey', table: 'users', def: 'CREATE UNIQUE INDEX users_pkey ON public.users USING btree (id)', constraintBacked: true },
      { schema: 'public', name: 'users_email_key', table: 'users', def: 'CREATE UNIQUE INDEX users_email_key ON public.users USING btree (email)', constraintBacked: true },
      { schema: 'public', name: 'orders_pkey', table: 'orders', def: 'CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)', constraintBacked: true },
    ],
    constraints: [
      { schema: 'public', table: 'users', name: 'users_pkey', type: 'p', def: 'PRIMARY KEY (id)', domain: false },
      { schema: 'public', table: 'users', name: 'users_email_key', type: 'u', def: 'UNIQUE (email)', domain: false },
      { schema: 'public', table: 'orders', name: 'orders_pkey', type: 'p', def: 'PRIMARY KEY (id)', domain: false },
      { schema: 'public', table: 'orders', name: 'orders_user_fk', type: 'f', def: 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE', domain: false },
      { schema: 'public', table: 'orders', name: 'orders_qty_check', type: 'c', def: 'CHECK ((qty > 0))', domain: false },
      { schema: 'public', table: 'pos_int', name: 'pos_int_check', type: 'c', def: 'CHECK ((VALUE > 0))', domain: true },
    ],
    extensions: [{ name: 'plpgsql', version: '1.0', schema: 'pg_catalog', defaultVersion: '1.0' }, { name: 'pgcrypto', version: '1.3', schema: 'public', defaultVersion: '1.3' }],
    types: [{ schema: 'public', name: 'order_status', kind: 'e', owner }, { schema: 'public', name: 'pos_int', kind: 'd', owner }],
    functions: [{ schema: 'public', name: 'set_updated', args: '', owner }],
    triggers: [{ schema: 'public', table: 'orders', name: 'trg_orders_updated' }],
    roles: [{ name: 'restorer' }],
    aclRel: acl ? [] : [], aclSchema: [], aclFunction: [], aclDatabase: [], aclDefault: [],
  };
}
