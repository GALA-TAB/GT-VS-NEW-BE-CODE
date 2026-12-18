const { Schema, model } = require('mongoose');

const EventTypeSchema = new Schema(

  {
    name: {
        type: String,
        required: true,
        trim: true
    },
    iconUrl: {
        type: String,
        default: ''
    },
    pendingIconUrl: {
        type: String,
        default: ''
    },
    iconStatus: {
        type: String,
        enum: ['none', 'pending', 'approved'],
        default: 'none'
    }
  },
  { timestamps: true }
);


module.exports = model('EventType', EventTypeSchema);

