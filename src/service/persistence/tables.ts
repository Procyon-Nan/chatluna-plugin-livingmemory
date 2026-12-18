import { DatabaseSync } from 'node:sqlite'
import type { Context } from 'cordis'
import type { Database } from '@cordisjs/plugin-database'
import type { SnapshotScope } from '../../contracts/memory.ts'
import { snapshotKey } from '../memory/helpers.ts'

export const name = 'chatluna-livingmemory-database'
export const inject = ['model', 'database']

// 旧表已从模型移除，通过记忆表定位同一个主库驱动。
export async function dropLegacyJobTable(ctx: Context) {
  const driver = ctx.database.select('living_memory_entry').driver
  if ('db' in driver && driver.db instanceof DatabaseSync) {
    driver.db.exec('DROP TABLE IF EXISTS living_memory_job')
    return
  }
  try {
    await driver.drop('living_memory_job')
  } catch (error) {
    if (error instanceof Error && 'code' in error &&
      (error.code === '42P01' || error.code === 'ER_BAD_TABLE_ERROR')) return
    throw error
  }
}

interface SnapshotRow extends SnapshotScope {
  id: string
  content: string
}

async function migrateSnapshots(database: Database) {
  await database.transact(async tx => {
    // 沿用旧版读取顺序。分批读取各范围最新的快照，避免同时展开所有历史检索结果。
    const rows = await tx.select('living_memory_snapshot')
      .orderBy('createdAt', 'desc').orderBy('id', 'asc')
      .execute(['id', 'presetId', 'conversationId'])
    // 已写入新主键但旧列尚未移除时，重启后保留已迁移的正文。
    const retained = new Set(rows.map(row => row.id))
    for (let i = 0; i < rows.length; i += 100) {
      const obsolete: string[] = []
      const latest: string[] = []
      for (const row of rows.slice(i, i + 100)) {
        const id = snapshotKey(row)
        if (row.id === id) continue
        obsolete.push(row.id)
        if (retained.has(id)) continue
        retained.add(id)
        latest.push(row.id)
      }
      if (latest.length) {
        const snapshots = await tx.get('living_memory_snapshot',
          { id: { $in: latest } }, ['presetId', 'conversationId', 'items']
        )
        await tx.upsert('living_memory_snapshot', snapshots.map(row => ({
          id: snapshotKey(row),
          presetId: row.presetId,
          conversationId: row.conversationId,
          content: row.items!.map(item => item.finalText.trim()).filter(Boolean).join('\n')
        })))
      }
      if (obsolete.length) await tx.remove('living_memory_snapshot', { id: { $in: obsolete } })
    }
  }).catch(error => {
    database.select('living_memory_snapshot').driver.ctx.logger.error('迁移记忆快照失败 %o', error)
    throw error
  })
}

export function defineLivingMemoryTables(ctx: Context) {
  ctx.model.extend(
    'living_memory_entry',
    {
      id: 'string(64)',
      presetId: 'string(255)',
      speakerKeys: {
        type: 'json',
        initial: []
      },
      type: 'string(32)',
      status: {
        type: 'string',
        length: 16,
        initial: 'active'
      },
      content: 'text',
      keywords: {
        type: 'json',
        initial: []
      },
      summary: {
        type: 'text',
        nullable: true,
        initial: null
      },
      sentiment: {
        type: 'text',
        nullable: true,
        initial: null
      },
      importance: {
        type: 'double',
        nullable: true,
        initial: null
      },
      sourceConversationId: {
        type: 'string',
        length: 255,
        nullable: true,
        initial: null
      },
      sourceLabel: {
        type: 'text',
        nullable: true,
        initial: null
      },
      sourceOrigins: 'array',
      createdAt: 'timestamp',
      updatedAt: 'timestamp'
    },
    {
      autoInc: false,
      primary: 'id',
      indexes: [['presetId', 'status', 'updatedAt']]
    }
  )

  ctx.model.extend(
    'living_memory_snapshot',
    {
      id: 'string(64)',
      presetId: 'string(255)',
      conversationId: { type: 'string', length: 255, nullable: true, initial: null },
      content: 'text'
    },
    {
      autoInc: false,
      primary: 'id'
    }
  )

  ctx.model.migrate('living_memory_snapshot', {
    query: 'text',
    items: 'json',
    createdAt: 'timestamp'
  }, migrateSnapshots)

  ctx.model.extend(
    'living_memory_entry_speaker',
    {
      id: 'string(64)',
      presetId: 'string(255)',
      speakerKey: 'string(255)',
      memoryId: 'string(64)'
    },
    {
      autoInc: false,
      primary: 'id',
      indexes: [
        ['presetId', 'speakerKey'],
        ['presetId', 'memoryId']
      ]
    }
  )

  ctx.model.extend(
    'living_memory_user_profile',
    {
      id: 'string(64)',
      presetId: 'string(255)',
      speakerKey: 'string(255)',
      speakerLabel: 'string(255)',
      content: 'text',
      createdAt: 'timestamp',
      updatedAt: 'timestamp'
    },
    {
      autoInc: false,
      primary: 'id'
    }
  )

  ctx.model.extend(
    'living_memory_preset_speaker',
    {
      id: 'string(64)',
      presetId: 'string(255)',
      speakerKey: 'string(255)',
      speakerLabel: 'string(255)',
      accounts: { type: 'json', nullable: true, initial: null },
      speakerAliases: {
        type: 'json',
        nullable: true,
        initial: null
      },
      speakerId: {
        type: 'string',
        length: 255,
        nullable: true,
        initial: null
      },
      platform: {
        type: 'string',
        length: 255,
        nullable: true,
        initial: null
      },
      createdAt: 'timestamp',
      updatedAt: 'timestamp'
    },
    {
      autoInc: false,
      primary: 'id'
    }
  )

  ctx.model.extend('living_memory_identity_backup', {
    id: 'string(262)',
    data: 'text'
  }, { primary: 'id' })

  // 每个预设缓存一张人设卡片，按 presetId 读取。
  ctx.model.extend(
    'living_memory_preset_persona',
    {
      presetId: 'string(255)',
      card: 'text',
      rawHash: 'string(64)',
      source: {
        type: 'string',
        length: 16,
        initial: 'generated'
      },
      totalLines: {
        type: 'integer',
        initial: 0
      },
      deletedLines: {
        type: 'integer',
        initial: 0
      },
      usedRawFallback: {
        type: 'boolean',
        initial: false
      },
      updatedAt: 'timestamp'
    },
    {
      autoInc: false,
      primary: 'presetId'
    }
  )
}

declare module '@cordisjs/plugin-database' {
  interface Tables {
    living_memory_entry: import('../../contracts/memory.ts').MemoryEntryRecord & { sourceLabel: string | null }
    living_memory_snapshot: SnapshotRow & {
      query?: string
      items?: { finalText: string }[]
      createdAt?: Date
    }
    living_memory_entry_speaker: import('./types.ts').LivingMemoryEntrySpeakerRecord
    living_memory_user_profile: import('../../contracts/memory.ts').UserProfileRecord
    living_memory_preset_speaker: import('./types.ts').PresetSpeakerTableRecord
    living_memory_identity_backup: { id: string; data: string }
    living_memory_preset_persona: import('../../contracts/memory.ts').PresetPersonaRecord
  }
}
