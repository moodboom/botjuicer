-- A Linux machine's distribution (its /etc/os-release ID): tells two Linux systems of one computer apart (lib/connect.js registerMachine).
ALTER TABLE machines ADD COLUMN flavor TEXT NOT NULL DEFAULT '';
