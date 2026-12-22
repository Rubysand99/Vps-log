package com.ruby.vpslog

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Chạy nền: nhận log từ VPS, lưu vào máy và báo khi có lỗi. */
class LogService : Service() {
    private var worker: Thread? = null
    private val lastAlert = HashMap<String, Long>()
    private val manager by lazy { getSystemService(NotificationManager::class.java) }
    private val power by lazy { getSystemService(PowerManager::class.java) }
    private val alarms by lazy { getSystemService(AlarmManager::class.java) }
    private val wakeLock by lazy {
        power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "vpslog:fetch").apply { setReferenceCounted(false) }
    }

    // Đánh thức luồng đang nghỉ: đến giờ lấy log hoặc bật màn hình
    private val signal = Object()
    private var woken = false
    private val screenOn = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = wake()
    }

    private fun wake() {
        synchronized(signal) {
            woken = true
            signal.notifyAll()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        manager.createNotificationChannel(
            NotificationChannel(STATUS, "Trạng thái kết nối", NotificationManager.IMPORTANCE_MIN)
        )
        manager.createNotificationChannel(
            NotificationChannel(ALERTS, "Lỗi dịch vụ", NotificationManager.IMPORTANCE_HIGH)
        )
        registerReceiver(screenOn, IntentFilter(Intent.ACTION_SCREEN_ON))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(1, notification(STATUS, "VPS Log", "Đang kết nối..."))
        val config = Config.load(this)
        if (config == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == TICK && worker?.isAlive == true) {
            wakeLock.acquire(60_000) // giữ máy thức đủ lâu để lấy log
            wake()
            return START_STICKY
        }
        worker?.interrupt()
        worker = Thread { run(config) }.also { it.start() }
        return START_STICKY
    }

    override fun onDestroy() {
        worker?.interrupt()
        worker = null
        alarms.cancel(tick())
        unregisterReceiver(screenOn)
        if (wakeLock.isHeld) wakeLock.release()
        super.onDestroy()
    }

    private fun run(config: Config) {
        val api = Api(config)
        val db = LogDb.get(this)
        val me = Thread.currentThread()
        var failingSince = 0L
        var reportedDown = false
        var status = ""
        var connected = false
        val saver = Config.prefs(this).getBoolean("saver", true)
        fun saving() = saver && !power.isInteractive
        fun setStatus(text: String) {
            if (text != status) {
                status = text
                manager.notify(1, notification(STATUS, "VPS Log", text))
            }
        }
        while (worker === me && !me.isInterrupted) {
            try {
                // wait=0 ở lần đầu để biết ngay là đã kết nối được
                val wait = if (connected && !saving()) 25 else 0
                val array = api.request("/logs?after=${cursor(db)}&wait=$wait").getJSONArray("lines")
                if (worker !== me) return
                val lines = (0 until array.length()).map {
                    val o = array.getJSONObject(it)
                    Line(o.getLong("id"), o.getLong("t"), o.getString("service"), o.getString("level"), o.getString("text"))
                }
                if (lines.isNotEmpty()) {
                    db.insert(lines)
                    Config.prefs(this).edit().putLong("cursor", lines.last().id).apply()
                }
                lines.filter { it.level != "info" }.forEach(::alert)
                failingSince = 0
                reportedDown = false
                connected = true
                if (!saving()) {
                    setStatus(CONNECTED)
                } else if (lines.size < 1000) { // đã nhận hết, nghỉ đến lượt sau
                    setStatus("Tiết kiệm pin, lấy log lúc " + SimpleDateFormat("HH:mm", Locale.US).format(Date()))
                    if (!sleep()) return
                }
            } catch (e: Exception) {
                if (worker !== me) return
                val now = System.currentTimeMillis()
                if (failingSince == 0L) failingSince = now
                setStatus("Mất kết nối: ${e.message}")
                connected = false
                if (!reportedDown && now - failingSince > 120_000) {
                    reportedDown = true
                    manager.notify(2, notification(ALERTS, "Mất kết nối VPS", "Không liên lạc được hơn 2 phút"))
                }
                if (saving()) {
                    if (!sleep()) return
                } else {
                    try {
                        Thread.sleep(10_000)
                    } catch (_: InterruptedException) {
                        return
                    }
                }
            }
        }
    }

    private fun tick(): PendingIntent = PendingIntent.getForegroundService(
        this, 1, Intent(this, LogService::class.java).setAction(TICK), PendingIntent.FLAG_IMMUTABLE
    )

    /** Hẹn giờ rồi cho máy ngủ. Trả về false nếu luồng bị dừng. */
    private fun sleep(): Boolean {
        alarms.setAndAllowWhileIdle(
            AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + SAVER_INTERVAL, tick()
        )
        return try {
            synchronized(signal) {
                if (wakeLock.isHeld) wakeLock.release()
                while (!woken && !power.isInteractive) signal.wait(SAVER_INTERVAL)
                woken = false
            }
            wakeLock.acquire(60_000)
            true
        } catch (_: InterruptedException) {
            false
        }
    }

    // Vị trí đã nhận, tách riêng để xoá log trong app không làm tải lại từ đầu
    private fun cursor(db: LogDb): Long =
        Config.prefs(this).getLong("cursor", -1).takeIf { it >= 0 } ?: db.lastId()

    // Mỗi dịch vụ báo tối đa 1 lần mỗi phút; bỏ qua lỗi cũ hơn 30 phút
    private fun alert(line: Line) {
        val now = System.currentTimeMillis()
        if (now - line.time > 1_800_000) return
        val important = line.level == "alert"
        val key = line.service + line.level
        if (!important && now - (lastAlert[key] ?: 0) < 60_000) return
        lastAlert[key] = now
        manager.notify(key.hashCode(), notification(ALERTS, line.service, line.text))
    }

    private fun notification(channel: String, title: String, text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
        )
        return Notification.Builder(this, channel)
            .setSmallIcon(R.drawable.ic_log)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(open)
            .setAutoCancel(channel == ALERTS)
            .build()
    }

    companion object {
        private const val STATUS = "status"
        private const val ALERTS = "alerts"
        private const val TICK = "com.ruby.vpslog.TICK"
        private const val SAVER_INTERVAL = 300_000L
        private const val CONNECTED = "Đã kết nối VPS"

        fun start(context: Context) {
            context.startForegroundService(Intent(context, LogService::class.java))
        }
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (Config.load(context) != null) LogService.start(context)
    }
}
