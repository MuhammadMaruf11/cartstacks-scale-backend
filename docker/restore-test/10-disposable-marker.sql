-- PHASE 09DA — server-side proof that this PostgreSQL server is a DISPOSABLE restore-test server.
-- Run automatically by the postgres image on first start (docker-entrypoint-initdb.d) of docker-compose.restore-test.yml.
-- The restore harness refuses any server that lacks this database + comment, or that also hosts a working database.
-- NEVER run this on the working/production server.
CREATE DATABASE bikubuy_disposable_marker;
COMMENT ON DATABASE bikubuy_disposable_marker IS 'bikubuy-disposable-restore-server-v1';
