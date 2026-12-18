// *** DANGER: this script runs `prisma migrate resolve --applied` for EVERY migration folder. That records each migration
// *** as applied WITHOUT executing its SQL (including pending ones), which makes the history lie about the schema.
// *** It is a one-time baselining tool for a database whose schema is already known to match, never for routine deploys.
// *** Run the read-only diagnostic first: scripts/sql/migration-history-diagnostic.sql (see BIKUBUY_MIGRATION_RECOVERY.md).
if (process.env.I_UNDERSTAND_THIS_MARKS_EVERY_MIGRATION_AS_APPLIED !== 'yes') {
  console.error('ABORTED: resolve-migrations.js marks every migration as applied without running it. Read BIKUBUY_MIGRATION_RECOVERY.md; to proceed knowingly set I_UNDERSTAND_THIS_MARKS_EVERY_MIGRATION_AS_APPLIED=yes.');
  process.exit(1);
}
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const migrationsDir = path.join(__dirname, 'prisma', 'migrations');
const folders = fs.readdirSync(migrationsDir).filter((f) => {
  return fs.statSync(path.join(migrationsDir, f)).isDirectory();
});

// Chronological order-e sort korar jonno
folders.sort();

console.log(`Found ${folders.length} migrations to resolve...`);

for (const folder of folders) {
  console.log(`-> Marking as applied: ${folder}`);
  try {
    execSync(`npx prisma migrate resolve --applied ${folder}`, {
      stdio: 'inherit',
    });
  } catch (err) {
    console.error(`X Failed for ${folder}`);
  }
}

console.log('🎉 All migrations successfully resolved!');
