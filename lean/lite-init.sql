\getenv app_password POSTIZ_DB_PASSWORD
CREATE ROLE postiz LOGIN PASSWORD :'app_password';
CREATE DATABASE postiz OWNER postiz;
REVOKE CONNECT ON DATABASE postiz FROM PUBLIC;
\connect postiz
CREATE SCHEMA postiz_lite AUTHORIZATION postiz;
