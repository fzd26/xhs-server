import express from 'express'
import cors from 'cors'
import 'dotenv/config'

const app = express()
app.use(cors({
  origin: process.env.ALLOWED_ORIGIN || '*',
  methods: ['GET', 'POST'],
}))
app.use(express.json())

// ─── 免费次数限制（按IP，每天重置）────────────────────────────────────
// 内存存储，重启清零。生产环境可换 Redis
const usageMap = new Map() // key: "ip:date" → count

const FREE_LIMIT = parseInt(process.env.FREE_DAILY_LIMIT || '3')
const API_KEY    = process.env.DEEPSEEK_API_KEY

function getUsageKey(ip) {
  const today = new Date().toISOString().slice(0, 10) // "2026-03-01"
  return `${ip}:${today}`
}

function getClientIP(req) {
  return (
    req.headers['x-forwarded-for']?.split(',')[0].trim() ||
    req.socket.remoteAddress ||
    'unknown'
  )
}

// ─── 健康检查 ───────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() })
})

// ─── 查询剩余次数 ────────────────────────────────────────────────────────
app.get('/api/usage', (req, res) => {
  const ip = getClientIP(req)
  const key = getUsageKey(ip)
  const used = usageMap.get(key) || 0
  res.json({
    used,
    limit: FREE_LIMIT,
    remaining: Math.max(0, FREE_LIMIT - used),
    resetAt: '每日 00:00 重置',
  })
})

// ─── 生成标题主接口 ──────────────────────────────────────────────────────
app.post('/api/generate', async (req, res) => {
  const ip = getClientIP(req)
  const key = getUsageKey(ip)
  const used = usageMap.get(key) || 0

  // 检查免费次数
  if (used >= FREE_LIMIT) {
    return res.status(429).json({
      error: 'limit_exceeded',
      message: `今日免费次数（${FREE_LIMIT}次）已用完，明日00:00重置`,
      used,
      limit: FREE_LIMIT,
    })
  }

  const { topic, style, count = 10 } = req.body

  if (!topic || !style) {
    return res.status(400).json({ error: '缺少 topic 或 style 参数' })
  }
  if (count < 1 || count > 20) {
    return res.status(400).json({ error: 'count 范围 1-20' })
  }

  const styleGuide = {
    zhongcao: '种草安利风格：使用感叹号、口语化表达、情绪词（绝了/爱了/封神），加emoji，引发购买冲动',
    ganghuo:  '干货分享风格：包含数字（3个/5步/7天），使用"方法""技巧""教程""攻略"等词，专业可信',
    gushi:    '故事叙事风格：用第一人称"我"开头，有时间感（终于/再也不/从此），有情节转折，真实感强',
    qinggan:  '情感共鸣风格：直击痛点，说出内心话，使用反问句或对话感，让读者感觉"说的就是我"',
  }

  const toneTags = {
    zhongcao: ['好用到哭', '真的绝', '超显白', '必入清单', '强烈推荐'],
    ganghuo:  ['实用干货', '避坑指南', '保姆级', '收藏备用', '新手必看'],
    gushi:    ['亲测有效', '亲身经历', '真实分享', '没想到', '后悔没早用'],
    qinggan:  ['感同身受', '说出心声', '太真实了', '泪目', '共鸣'],
  }

  const prompt = `你是一位专业的小红书爆款标题创作专家，擅长写出高点击率、高转化率的标题。

主题：${topic}
风格：${styleGuide[style] || styleGuide.zhongcao}

请严格按照以下JSON格式返回${count}个标题，不要有其他内容：

{
  "titles": [
    {
      "text": "标题内容（包含emoji，20-30字左右）",
      "score": 85,
      "tags": ["标签1", "标签2"]
    }
  ]
}

要求：
1. 每个标题风格都略有不同，不要重复模板
2. 结合当前流行的小红书标题套路：疑问句、数字、对比、悬念、福利感
3. score是预估点击率分数（70-99之间）
4. tags从这些中选2个：[${(toneTags[style] || toneTags.zhongcao).join('、')}]
5. 必须是合法JSON，不要markdown代码块`

  try {
    const dsResp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.9,
        max_tokens: 2000,
      }),
    })

    if (!dsResp.ok) {
      const errData = await dsResp.json().catch(() => ({}))
      console.error('DeepSeek error:', errData)
      return res.status(502).json({ error: 'AI服务异常，请稍后重试' })
    }

    const data = await dsResp.json()
    const content = data.choices?.[0]?.message?.content ?? ''

    // 解析JSON
    const jsonMatch = content.match(/\{[\s\S]*\}/)
    if (!jsonMatch) {
      return res.status(502).json({ error: '返回格式异常，请重试' })
    }
    const parsed = JSON.parse(jsonMatch[0])
    const titles = (parsed.titles || []).map((t, i) => ({ ...t, id: i }))

    // 计数 +1
    usageMap.set(key, used + 1)

    res.json({
      titles,
      usage: {
        used: used + 1,
        limit: FREE_LIMIT,
        remaining: Math.max(0, FREE_LIMIT - used - 1),
      },
    })
  } catch (err) {
    console.error('Server error:', err)
    res.status(500).json({ error: '服务器错误，请稍后重试' })
  }
})

// ─── 启动 ────────────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT || '3456')
app.listen(PORT, () => {
  console.log(`✅ XHS Server running on http://localhost:${PORT}`)
  console.log(`   Free daily limit: ${FREE_LIMIT} requests/IP`)
})
