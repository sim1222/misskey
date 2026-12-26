export class chartGroupDateIndexes1796870000000 {
    name = 'chartGroupDateIndexes1796870000000'

    async up(queryRunner) {
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart__hashtag_group_date" ON "__chart__hashtag" ("group", "date")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart__instance_group_date" ON "__chart__instance" ("group", "date")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart__per_user_drive_group_date" ON "__chart__per_user_drive" ("group", "date")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart__per_user_following_group_date" ON "__chart__per_user_following" ("group", "date")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart__per_user_notes_group_date" ON "__chart__per_user_notes" ("group", "date")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart__per_user_reaction_group_date" ON "__chart__per_user_reaction" ("group", "date")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart_day__hashtag_group_date" ON "__chart_day__hashtag" ("group", "date")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart_day__instance_group_date" ON "__chart_day__instance" ("group", "date")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart_day__per_user_drive_group_date" ON "__chart_day__per_user_drive" ("group", "date")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart_day__per_user_following_group_date" ON "__chart_day__per_user_following" ("group", "date")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart_day__per_user_notes_group_date" ON "__chart_day__per_user_notes" ("group", "date")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX___chart_day__per_user_reaction_group_date" ON "__chart_day__per_user_reaction" ("group", "date")`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_25a97c02003338124b2b75fdbc"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_39ee857ab2f23493037c6b6631"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_30bf67687f483ace115c5ca642"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_b77d4dd9562c3a899d9a286fcd"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_5048e9daccbbbc6d567bb142d3"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_229a41ad465f9205f1f5703291"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_8f589cf056ff51f09d6096f645"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_fea7c0278325a1a2492f2d6acb"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_62aa5047b5aec92524f24c701d"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_e4849a3231f38281280ea4c0ee"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_c5545d4b31cdc684034e33b81c"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_d54b653660d808b118e36c184c"`);
    }

    async down(queryRunner) {
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_d54b653660d808b118e36c184c" ON "__chart_day__per_user_reaction" ("date", "group")`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_c5545d4b31cdc684034e33b81c" ON "__chart_day__per_user_notes" ("date", "group")`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_e4849a3231f38281280ea4c0ee" ON "__chart_day__per_user_following" ("date", "group")`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_62aa5047b5aec92524f24c701d" ON "__chart_day__per_user_drive" ("date", "group")`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_fea7c0278325a1a2492f2d6acb" ON "__chart_day__instance" ("date", "group")`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_8f589cf056ff51f09d6096f645" ON "__chart_day__hashtag" ("date", "group")`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_229a41ad465f9205f1f5703291" ON "__chart__per_user_reaction" ("date", "group")`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_5048e9daccbbbc6d567bb142d3" ON "__chart__per_user_notes" ("date", "group")`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_b77d4dd9562c3a899d9a286fcd" ON "__chart__per_user_following" ("date", "group")`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_30bf67687f483ace115c5ca642" ON "__chart__per_user_drive" ("date", "group")`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_39ee857ab2f23493037c6b6631" ON "__chart__instance" ("date", "group")`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_25a97c02003338124b2b75fdbc" ON "__chart__hashtag" ("date", "group")`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart_day__per_user_reaction_group_date"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart_day__per_user_notes_group_date"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart_day__per_user_following_group_date"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart_day__per_user_drive_group_date"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart_day__instance_group_date"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart_day__hashtag_group_date"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart__per_user_reaction_group_date"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart__per_user_notes_group_date"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart__per_user_following_group_date"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart__per_user_drive_group_date"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart__instance_group_date"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX___chart__hashtag_group_date"`);
    }
}
