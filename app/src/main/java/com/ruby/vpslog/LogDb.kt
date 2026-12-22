package com.ruby.vpslog

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

data class Line(
    val id: Long,
    val time: Long,
    val service: String,
    val level: String,
    val text: String,
)

class LogDb private constructor(context: Context) : SQLiteOpenHelper(context, "logs.db", null, 1) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE logs(id INTEGER PRIMARY KEY, time INTEGER, service TEXT, level TEXT, text TEXT)")
        db.execSQL("CREATE INDEX logs_service ON logs(service)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    fun insert(lines: List<Line>) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (l in lines) {
                val values = ContentValues().apply {
                    put("id", l.id)
                    put("time", l.time)
                    put("service", l.service)
                    put("level", l.level)
                    put("text", l.text)
                }
                db.insertWithOnConflict("logs", null, values, SQLiteDatabase.CONFLICT_IGNORE)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun lastId(): Long = scalar("SELECT IFNULL(MAX(id), 0) FROM logs")

    private fun scalar(sql: String): Long = readableDatabase.rawQuery(sql, null).use {
        it.moveToFirst()
        it.getLong(0)
    }

    fun services(): List<String> =
        readableDatabase.rawQuery("SELECT DISTINCT service FROM logs ORDER BY service", null).use {
            buildList { while (it.moveToNext()) add(it.getString(0)) }
        }

    /** 500 dòng mới nhất khớp bộ lọc, cũ trước mới sau. */
    fun query(service: String?, errorsOnly: Boolean, search: String): List<Line> =
        select(service, errorsOnly, search, "ORDER BY id DESC LIMIT 500") { it.toList().asReversed() }

    /** Duyệt mọi dòng khớp bộ lọc, cũ trước mới sau, không giới hạn số lượng. */
    fun <T> all(service: String?, errorsOnly: Boolean, search: String, use: (Sequence<Line>) -> T): T =
        select(service, errorsOnly, search, "ORDER BY id", use)

    private fun <T> select(
        service: String?, errorsOnly: Boolean, search: String, order: String, use: (Sequence<Line>) -> T,
    ): T {
        val where = mutableListOf("1")
        val args = mutableListOf<String>()
        if (service != null) {
            where += "service = ?"
            args += service
        }
        if (errorsOnly) where += "level != 'info'"
        if (search.isNotEmpty()) {
            where += "text LIKE ? ESCAPE '\\'"
            args += "%" + search.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        }
        val sql = "SELECT id, time, service, level, text FROM logs WHERE " +
            where.joinToString(" AND ") + " " + order
        return readableDatabase.rawQuery(sql, args.toTypedArray()).use {
            use(generateSequence {
                if (it.moveToNext()) Line(it.getLong(0), it.getLong(1), it.getString(2), it.getString(3), it.getString(4))
                else null
            })
        }
    }

    fun clear() {
        writableDatabase.delete("logs", null, null)
    }

    companion object {
        @Volatile
        private var instance: LogDb? = null

        fun get(context: Context): LogDb = instance ?: synchronized(this) {
            instance ?: LogDb(context.applicationContext).also { instance = it }
        }
    }
}
