import { createSpeakerKey } from '../src/service/memory/speaker_identity.ts'
import { Context } from 'cordis'
import { database as conversationsDatabase } from '@chatluna/conversations'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import { defineLivingMemoryTables } from '../src/service/persistence/tables.ts'
import { LivingMemoryRepository } from '../src/service/persistence/repository.ts'

/**
 * 每个测试独立的内存 SQLite 实例。表定义必须在驱动加载后注册：`ctx.model.extend`
 * 依赖 `model` 服务，字段与索引的迁移在 `database.prepared()` 时统一执行。
 */
export const withLivingMemoryRepository = async <T>(
  callback: (ctx: Context, repository: LivingMemoryRepository) => Promise<T>
) => {
  const ctx = new Context()
  ctx.baseUrl = process.cwd()
  await ctx.plugin(Database)
  await ctx.plugin(SQLiteDriver, { path: ':memory:' })
  await ctx.plugin(conversationsDatabase)
  defineLivingMemoryTables(ctx)
  await ctx.database.prepared()

  try {
    return await callback(ctx, new LivingMemoryRepository(ctx))
  } finally {
    await ctx.fiber.dispose()
  }
}
export function testSpeaker(speakerLabel: string, speakerId = speakerLabel, platform = 'onebot') {
    return { speakerLabel, nickname: speakerLabel, speakerId, platform, speakerKey: createSpeakerKey(platform, speakerId) }
}
