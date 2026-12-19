import mongoose from "mongoose";

const sequenceCounterSchema = new mongoose.Schema(
  {
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
      index: true,
    },
    scope: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
    },
    year: {
      type: Number,
      required: true,
    },
    seq: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

sequenceCounterSchema.index(
  { companyId: 1, scope: 1, year: 1 },
  { unique: true, name: "unique_company_scope_year_sequence" }
);

export const SequenceCounter =
  mongoose.models.SequenceCounter ||
  mongoose.model("SequenceCounter", sequenceCounterSchema);

export default SequenceCounter;
