const Joi = require('joi');

const iconUrlRule = Joi.string().uri({ scheme: ['http', 'https'] }).max(2048);

const eventTypeSchema = Joi.object({
  name: Joi.string().min(2).max(100).required().messages({
    'string.min': 'Name must be at least 2 characters long.',
    'string.max': 'Name must be at most 100 characters long.',
    'any.required': 'Name is required.'
  }),
  iconUrl: iconUrlRule.optional().messages({
    'string.uri': 'Icon URL must be a valid http(s) URL.'
  })
});

const eventTypeIconSchema = Joi.object({
  iconUrl: iconUrlRule.required().messages({
    'string.uri': 'Icon URL must be a valid http(s) URL.',
    'any.required': 'Icon URL is required.'
  })
});

module.exports = { eventTypeSchema, eventTypeIconSchema };
