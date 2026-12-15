import { DatabaseSync } from 'node:sqlite'
import type { Context } from 'cordis'
import type {} from '@cordisjs/plugin-database'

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
      query: 'text',
      items: {
        type: 'json',
        initial: []
      },
      createdAt: 'timestamp'
    },
    {
      autoInc: false,
      primary: 'id'
    }
  )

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
      sourceMemoryIds: {
        type: 'json',
        initial: []
      },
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
    living_memory_snapshot: import('../../contracts/memory.ts').MemorySnapshotRecord
    living_memory_entry_speaker: import('./types.ts').LivingMemoryEntrySpeakerRecord
    living_memory_user_profile: import('../../contracts/memory.ts').UserProfileRecord
    living_memory_preset_speaker: import('./types.ts').PresetSpeakerTableRecord
    living_memory_identity_backup: { id: string; data: string }
    living_memory_preset_persona: import('../../contracts/memory.ts').PresetPersonaRecord
  }
}
