import mongoose from 'mongoose';

const huntLogSchema = new mongoose.Schema({
  name: { type: String, default: 'Hunt' },
  participants: [{ type: String }],
  totalProfit: { type: Number, default: 0 },
  perPlayer: { type: Number, default: 0 },
  duration: { type: String, default: '00:00h' },
  profitPerHour: { type: Number, default: 0 },
  submittedBy: { type: String, default: 'Unknown' },
  createdAt: { type: Date, default: Date.now },
});

const HuntLog = mongoose.model('HuntLog', huntLogSchema, 'huntlogs');

export default HuntLog;
