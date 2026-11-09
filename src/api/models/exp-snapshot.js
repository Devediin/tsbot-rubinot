import mongoose from 'mongoose';

const expSnapshotSchema = new mongoose.Schema({
  name: { type: String },
  dateKey: { type: String },
  rank: { type: Number },
  level: { type: Number },
  experience: { type: Number },
  type: { type: String }, // 'friend' ou 'enemy'
}, { timestamps: true });

// Index para busca rápida
expSnapshotSchema.index({ name: 1, dateKey: 1 }, { unique: true });

const ExpSnapshot = mongoose.model('ExpSnapshot', expSnapshotSchema, 'expsnapshots');

export default ExpSnapshot;
