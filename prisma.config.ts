import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'libraries/nestjs-libraries/src/database/prisma/schema.prisma',
  datasource: { url: process.env.DATABASE_URL },
});
