import 'dotenv/config'
import express from 'express'
import mongoose from 'mongoose'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import {
  ensureMatch, saveMatch, nextSeq, saveBall, getBalls, createUser,
  findUserByEmail, findUserById, publicUser, createPrediction,
  getPredictions, getLeaderboard, getChats, addChat, scoreOver
} from '../server/src/store.js'

const app = express()
app.use(express.json())

const secret = process.env.JWT_SECRET || 'krikbuzz-local-development-secret'
let databaseConnected = false
let lastServerlessBall = 0

async function connectDatabase() {
  if (databaseConnected) return
  if (!process.env.MONGODB_URI) return
  try { await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 3000 }); databaseConnected = true } catch {}
}

function scoreboard(match) {
  const overs = `${Math.floor(match.legalBalls / 6)}.${match.legalBalls % 6}`
  const currentRunRate = match.legalBalls ? (match.score / (match.legalBalls / 6)).toFixed(2) : '0.00'
  const requiredRunRate = match.target > match.score ? ((match.target - match.score) / Math.max(1, 20 - match.legalBalls / 6)).toFixed(2) : null
  return { score: match.score, wickets: match.wickets, overs, legalBalls: match.legalBalls, currentRunRate, requiredRunRate, target: match.target, teams: match.teams, striker: match.striker, nonStriker: match.nonStriker, bowler: match.bowler, status: match.status }
}

async function generateDelivery(matchId) {
  await connectDatabase()
  const match = await ensureMatch(matchId)
  const seq = await nextSeq(matchId)
  const roll = Math.random()
  let runs = 0
  let extras = 'none'
  let wicket = false
  if (roll < 0.08) wicket = true
  else if (roll < 0.12) extras = 'wide', runs = 1
  else if (roll < 0.16) extras = 'noball', runs = 1
  else if (roll < 0.45) runs = 1
  else if (roll < 0.58) runs = 2
  else if (roll < 0.64) runs = 3
  else if (roll < 0.82) runs = 4
  else if (roll < 0.9) runs = 6

  const isLegal = extras === 'none'
  const previousOver = Math.floor(match.legalBalls / 6)
  match.score += runs
  match.wickets = Math.min(10, match.wickets + (wicket ? 1 : 0))
  if (extras !== 'none') match.extras = (match.extras || 0) + runs
  if (isLegal) match.legalBalls += 1
  match.lastUpdated = new Date()

  const ball = {
    matchId, innings: match.innings, seq,
    over: Math.floor(match.legalBalls / 6) + (match.legalBalls % 6 ? 1 : 0),
    ball: match.legalBalls % 6 || 6,
    runs, extras, wicket, striker: match.striker, bowler: match.bowler,
    scoreboard: scoreboard(match), timestamp: new Date()
  }
  ball.commentary = wicket ? `WICKET! ${match.bowler} takes the wicket.` : extras === 'wide' ? 'Wide! An extra is added.' : extras === 'noball' ? 'No ball! The over continues.' : runs === 6 ? 'SIX! That is launched over the boundary.' : runs === 4 ? 'FOUR! Crisp timing sends it to the rope.' : runs === 0 ? 'Dot ball. Good pressure from the bowler.' : `${runs} run${runs === 1 ? '' : 's'} added to the total.`

  if (!await saveBall(ball)) return null
  await saveMatch(match)
  const newOver = Math.floor(match.legalBalls / 6)
  if (newOver > previousOver) await scoreOver(matchId, match.innings, newOver)
  if (match.score >= match.target) match.status = 'CHASE COMPLETE'
  if (match.wickets >= 10) match.status = 'INNINGS COMPLETE'
  await saveMatch(match)
  return ball
}

function auth(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer /, '')
  if (!token) return res.status(401).json({ error: 'Authentication required' })
  try { req.user = jwt.verify(token, secret); next() } catch { res.status(401).json({ error: 'Invalid or expired token' }) }
}

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }))

app.post('/api/auth/signup', async (req, res) => {
  await connectDatabase()
  const { name, email, password } = req.body || {}
  if (!name || !email || !password || password.length < 6) return res.status(400).json({ error: 'Name, valid email and 6-character password are required' })
  if (await findUserByEmail(email)) return res.status(409).json({ error: 'Email already registered' })
  const normalizedEmail = email.trim().toLowerCase()
  const role = normalizedEmail === process.env.ADMIN_EMAIL?.toLower() ? 'admin' : 'fan'
  const user = await createUser({ name: name.trim(), email: normalizedEmail, passwordHash: await bcrypt.hash(password, 10), role })
  res.status(201).json({ token: jwt.sign({ id: String(user._id), role: user.role }, secret, { expiresIn: '7d' }), user: publicUser(user) })
})

app.post('/api/auth/login', async (req, res) => {
  await connectDatabase()
  const { email, password } = req.body || {}
  const user = await findUserByEmail(email || '')
  if (!user || !(await bcrypt.compare(password || '', user.passwordHash))) return res.status(401).json({ error: 'Invalid credentials' })
  res.json({ token: jwt.sign({ id: String(user._id), role: user.role }, secret, { expiresIn: '7d' }), user: publicUser(user) })
})

app.get('/api/matches', async (_req, res) => {
  await connectDatabase()
  const match = await ensureMatch('demo')
  const now = Date.now()
  if (now - lastServerlessBall >= 3000) {
    await generateDelivery('demo')
    lastServerlessBall = now
  }
  res.json({ matches: [{ matchId: 'demo', ...scoreboard(await ensureMatch('demo')), venue: 'Wankhede Stadium, Mumbai' }] })
})

app.get('/api/matches/:id/balls', async (req, res) => {
  await connectDatabase()
  res.json({ balls: await getBalls(req.params.id, req.query.since || 0) })
})

app.post('/api/matches/:id/predictions', auth, async (req, res) => {
  await connectDatabase()
  const match = await ensureMatch(req.params.id)
  const { innings, over, bucket } = req.body || {}
  const currentOver = Math.floor(match.legalBalls / 6) + 1
  if (![1, 2].includes(Number(innings)) || !['0-5', '6-10', '11+'].includes(bucket)) return res.status(400).json({ error: 'Invalid prediction' })
  if (Number(innings) !== match.innings || Number(over) !== currentOver) return res.status(422).json({ error: 'Prediction is locked or belongs to a past/future over' })
  const prediction = await createPrediction({ userId: req.user.id, matchId: req.params.id, innings: Number(innings), over: Number(over), bucket })
  if (!prediction) return res.status(409).json({ error: 'Prediction already submitted for this over' })
  res.status(201).json({ prediction })
})

app.get('/api/matches/:id/predictions/history', auth, async (req, res) => res.json({ predictions: await getPredictions(req.params.id, req.user.id) }))
app.get('/api/matches/:id/leaderboard', async (req, res) => res.json({ leaderboard: await getLeaderboard(req.params.id) }))

app.post('/api/matches/:id/chat', auth, async (req, res) => {
  await connectDatabase()
  const user = await findUserById(req.user.id)
  if (!user) return res.status(401).json({ error: 'User not found' })
  const text = String(req.body?.text || '').trim()
  if (!text || text.length > 500) return res.status(400).json({ error: 'Chat message must be 1-500 characters' })
  const chat = await addChat({ userId: user._id, name: user.name, matchId: req.params.id, text })
  res.status(201).json({ message: { id: String(chat._id), name: chat.name, text: chat.text, timestamp: chat.timestamp } })
})

app.get('/api/matches/:id/chat', async (req, res) => {
  await connectDatabase()
  const chats = await getChats(req.params.id)
  res.json({ messages: chats.map((chat) => ({ id: String(chat._id), name: chat.name, text: chat.text, timestamp: chat.timestamp })).reverse() })
})

app.post('/api/matches/:id/ask', async (req, res) => {
  await connectDatabase()
  const match = await ensureMatch(req.params.id)
  const answer = `${match.teams.batting} are ${match.score}/${match.wickets} after ${Math.floor(match.legalBalls / 6)}.${match.legalBalls % 6} overs. ${match.striker} is batting with ${match.nonStriker}; ${match.bowler} has the ball.`
  res.json({ answer })
})

app.post('/api/matches/:id/simulate', auth, async (req, res) => {
  await connectDatabase()
  const user = await findUserById(req.user.id)
  if (user?.role !== 'admin') return res.status(403).json({ error: 'Admin role required' })
  res.json({ event: await generateDelivery(req.params.id) })
})

export default app
