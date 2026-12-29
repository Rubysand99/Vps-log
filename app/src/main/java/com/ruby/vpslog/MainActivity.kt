package com.ruby.vpslog

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.view.ViewGroup
import android.widget.BaseAdapter
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.TextView
import android.widget.Toast
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class MainActivity : Activity() {
    private val handler = Handler(Looper.getMainLooper())
    private val db by lazy { LogDb.get(this) }
    private lateinit var search: EditText
    private lateinit var tabs: LinearLayout
    private lateinit var tabScroll: HorizontalScrollView
    private var selected: String? = null // null = tất cả dịch vụ
    private lateinit var errorsOnly: CheckBox
    private lateinit var list: ListView
    private val logs = LogAdapter()
    private var names = listOf<String>()
    private var shownState = ""

    private val refresher = object : Runnable {
        override fun run() {
            refresh()
            handler.postDelayed(this, 1500)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        search = EditText(this).apply {
            hint = "Tìm trong log"
            isSingleLine = true
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) = Unit
                override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) = Unit
                override fun afterTextChanged(s: Editable?) = refresh()
            })
        }
        tabs = LinearLayout(this)
        tabScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            addView(tabs)
        }
        errorsOnly = CheckBox(this).apply {
            text = "Chỉ lỗi"
            setOnCheckedChangeListener { _, _ -> refresh() }
        }
        list = ListView(this).apply {
            adapter = logs
            divider = null
            setOnItemLongClickListener { _, _, position, _ ->
                getSystemService(ClipboardManager::class.java)
                    .setPrimaryClip(ClipData.newPlainText("log", logs.lines[position].text))
                toast("Đã chép dòng log")
                true
            }
        }
        val buttons = LinearLayout(this).apply {
            addView(button("Khởi động lại") { chooseRestart() }, LinearLayout.LayoutParams(0, WRAP, 1f))
            addView(button("Cài đặt") { showSettings() }, LinearLayout.LayoutParams(0, WRAP, 1f))
        }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(search)
            addView(tabScroll)
            addView(errorsOnly)
            addView(list, LinearLayout.LayoutParams(MATCH, 0, 1f))
            addView(buttons)
        })

        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        if (Config.load(this) == null) askCode() else LogService.start(this)
    }

    override fun onResume() {
        super.onResume()
        handler.post(refresher)
    }

    override fun onPause() {
        handler.removeCallbacks(refresher)
        super.onPause()
    }

    private fun button(label: String, action: () -> Unit) = Button(this).apply {
        text = label
        setOnClickListener { action() }
    }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    private fun refresh() {
        if (!::list.isInitialized) return
        val current = db.services()
        if (current != names || tabs.childCount == 0) {
            names = current
            if (selected !in names) selected = null
            buildTabs()
        }
        val service = selected
        val term = search.text.toString()
        val state = "$service|${errorsOnly.isChecked}|$term|${db.lastId()}"
        if (state == shownState) return
        val filterChanged = shownState.substringBeforeLast('|') != state.substringBeforeLast('|')
        shownState = state
        val atBottom = list.lastVisiblePosition >= logs.count - 2
        logs.lines = db.query(service, errorsOnly.isChecked, term)
        logs.notifyDataSetChanged()
        if (atBottom || filterChanged) list.setSelection(logs.count - 1)
    }

    // Mỗi dịch vụ một tab, vuốt ngang để xem thêm
    private fun buildTabs() {
        tabs.removeAllViews()
        for (name in listOf<String?>(null) + names) {
            tabs.addView(TextView(this).apply {
                text = name ?: "Tất cả"
                textSize = 15f
                setPadding(36, 24, 36, 24)
                val active = name == selected
                setTextColor(if (active) Color.WHITE else Color.GRAY)
                setTypeface(null, if (active) Typeface.BOLD else Typeface.NORMAL)
                setBackgroundColor(if (active) Color.rgb(46, 125, 50) else Color.TRANSPARENT)
                setOnClickListener {
                    selected = name
                    buildTabs()
                    refresh()
                }
            })
        }
    }

    private fun askCode() {
        val input = EditText(this).apply { hint = "vpslog://..." }
        AlertDialog.Builder(this)
            .setTitle("Dán mã kết nối")
            .setMessage("Trên VPS, chạy: npm run pair")
            .setView(input)
            .setPositiveButton("Kết nối") { _, _ ->
                val code = input.text.toString()
                if (Config.parse(code) == null) {
                    toast("Mã không đúng")
                    askCode()
                } else {
                    val old = Config.load(this)
                    if (old != null && old.fingerprint != Config.parse(code)?.fingerprint) {
                        db.clear()
                        Config.prefs(this).edit().remove("cursor").apply()
                    }
                    Config.prefs(this).edit().putString("code", code.trim()).apply()
                    LogService.start(this)
                }
            }
            .setNegativeButton("Để sau", null)
            .show()
    }

    @SuppressLint("BatteryLife")
    private fun showSettings() {
        val power = getSystemService(PowerManager::class.java)
        val battery = if (power.isIgnoringBatteryOptimizations(packageName)) "Pin: đã cho chạy nền ✓"
        else "Cho phép chạy nền (tắt tối ưu pin)"
        val saver = Config.prefs(this).getBoolean("saver", true)
        val saverLabel = "Tiết kiệm pin khi tắt màn hình: " + if (saver) "BẬT" else "TẮT"
        val items = arrayOf("Đổi mã kết nối", battery, "Xoá log đã lưu", "Xuất ra file", saverLabel)
        AlertDialog.Builder(this).setItems(items) { _, which ->
            when (which) {
                0 -> askCode()
                1 -> startActivity(
                    Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
                )
                3 -> chooseExportFile()
                4 -> {
                    Config.prefs(this).edit().putBoolean("saver", !saver).apply()
                    if (Config.load(this) != null) LogService.start(this)
                    toast(if (saver) "Đã tắt tiết kiệm pin" else "Đã bật tiết kiệm pin")
                }
                2 -> confirm("Xoá toàn bộ log đã lưu trong máy?") {
                    db.clear()
                    shownState = ""
                    logs.lines = emptyList()
                    logs.notifyDataSetChanged()
                }
            }
        }.show()
    }

    private fun chooseExportFile() {
        val name = "vps-log-" + SimpleDateFormat("yyyyMMdd-HHmm", Locale.US).format(Date()) + ".txt"
        startActivityForResult(
            Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("text/plain")
                .putExtra(Intent.EXTRA_TITLE, name),
            EXPORT
        )
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        val uri = data?.data
        if (requestCode != EXPORT || resultCode != RESULT_OK || uri == null) return
        // Xuất theo bộ lọc đang chọn; không lọc thì là toàn bộ log
        val service = selected
        val onlyErrors = errorsOnly.isChecked
        val term = search.text.toString()
        toast("Đang xuất file...")
        background({
            val format = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US)
            val output = contentResolver.openOutputStream(uri, "wt") ?: error("Không mở được file")
            output.bufferedWriter().use { writer ->
                db.all(service, onlyErrors, term) { lines ->
                    var count = 0
                    for (l in lines) {
                        writer.write("${format.format(Date(l.time))} [${l.service}] ${l.text}\n")
                        count++
                    }
                    count
                }
            }
        }) { toast("Đã xuất $it dòng") }
    }

    private fun confirm(message: String, action: () -> Unit) {
        AlertDialog.Builder(this)
            .setMessage(message)
            .setPositiveButton("Đồng ý") { _, _ -> action() }
            .setNegativeButton("Huỷ", null)
            .show()
    }

    private fun chooseRestart() {
        val config = Config.load(this) ?: return askCode()
        background({ Api(config).request("/services").getJSONArray("services") }) { array ->
            val found = (0 until array.length()).map { array.getJSONObject(it) }
            val labels = found.map { "${it.getString("name")}  (${it.getString("status")})" }.toTypedArray()
            AlertDialog.Builder(this)
                .setTitle("Khởi động lại dịch vụ nào?")
                .setItems(labels) { _, which ->
                    val chosen = found[which]
                    confirm("Khởi động lại ${chosen.getString("name")}?") {
                        background({ Api(config).request("/restart?id=${chosen.getInt("id")}", "POST") }) {
                            toast("Đã khởi động lại")
                        }
                    }
                }
                .show()
        }
    }

    private fun <T> background(work: () -> T, done: (T) -> Unit) {
        Thread {
            val result = runCatching(work)
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                result.onSuccess(done).onFailure { toast("Không được: ${it.message}") }
            }
        }.start()
    }

    private inner class LogAdapter : BaseAdapter() {
        var lines = listOf<Line>()
        private val format = SimpleDateFormat("dd/MM HH:mm:ss", Locale.US)

        override fun getCount() = lines.size
        override fun getItem(position: Int) = lines[position]
        override fun getItemId(position: Int) = lines[position].id

        override fun getView(position: Int, convertView: View?, parent: ViewGroup?): View {
            val view = convertView as? TextView ?: TextView(this@MainActivity).apply {
                typeface = Typeface.MONOSPACE
                textSize = 12f
                setPadding(16, 4, 16, 4)
            }
            val line = lines[position]
            val from = if (selected == null) "[${line.service}] " else ""
            view.text = "${format.format(Date(line.time))} $from${line.text}"
            view.setTextColor(
                when (line.level) {
                    "error" -> Color.rgb(255, 110, 110)
                    "alert" -> Color.rgb(255, 180, 60)
                    else -> Color.LTGRAY
                }
            )
            return view
        }
    }

    private companion object {
        const val EXPORT = 2
        const val MATCH = LinearLayout.LayoutParams.MATCH_PARENT
        const val WRAP = LinearLayout.LayoutParams.WRAP_CONTENT
    }
}
