-- Runs once, on an empty PostgreSQL volume. Keep the bootstrap role out of the apps.
\getenv app_password POSTIZ_DB_PASSWORD
\getenv worker_password TEMPORAL_DB_PASSWORD
CREATE ROLE postiz LOGIN PASSWORD :'app_password';
CREATE ROLE temporal LOGIN PASSWORD :'worker_password';
CREATE DATABASE postiz OWNER postiz;
CREATE DATABASE temporal OWNER temporal;
CREATE DATABASE temporal_visibility OWNER temporal;
REVOKE CONNECT ON DATABASE postiz FROM PUBLIC;
REVOKE CONNECT ON DATABASE temporal FROM PUBLIC;
REVOKE CONNECT ON DATABASE temporal_visibility FROM PUBLIC;
