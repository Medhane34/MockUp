// src/schemas/buyer.ts

import { defineType, defineField } from 'sanity';

export default defineType({
    name: 'buyer',
    title: 'Buyer / Lead',
    type: 'document',
    fields: [
        // defineField({ name: 'telegramId', title: 'Telegram ID', type: 'string', validation: Rule => Rule.required() }),

        defineField({ name: 'telegramId', type: 'string', validation: Rule => Rule.required() }),
        defineField({ name: 'username', type: 'string' }),
        defineField({ name: 'firstName', type: 'string' }),
        defineField({ name: 'phone', type: 'string', description: 'Phone number shared via Telegram contact' }),
        defineField({ name: 'preferredLanguage', type: 'string', options: { list: ['en', 'am'] } }),
        defineField({ name: 'interests', type: 'array', of: [{ type: 'string' }] }),
        defineField({ name: 'firstInteraction', type: 'datetime' }),
        defineField({ name: 'lastInteraction', type: 'datetime' }),
        defineField({ name: 'totalMessages', type: 'number', initialValue: 0 }),
        defineField({ name: 'onboardingStep', type: 'string' }),   // e.g., "welcome", "name", "phone", "completed"

        defineField({
            name: 'leadScore',
            title: 'Lead Score',
            type: 'number',
            initialValue: 0,
        }),
        // New fields for Qualification System

        {
            name: 'qualificationStage',
            title: 'Qualification Stage',
            type: 'string',

            initialValue: 'new',
        },
        {
            name: 'intentType',
            title: 'Detected Intent',
            type: 'string',
        },
        {
            name: 'coreNeed',
            title: 'Core Need / Pain Point',
            type: 'text',
        },
        {
            name: 'budgetRange',
            title: 'Budget Range (ETB)',
            type: 'string',


        },
        // Inside your Sanity Studio schemas configuration file for 'buyer':
        {
            name: 'timeline',
            title: 'Purchase Timeline',
            type: 'string',

        },

        {
            name: 'qualificationNotes',
            title: 'AI Qualification Notes',
            type: 'text',
        },
        {
            name: 'lastQualifiedAt',
            title: 'Last Qualified At',
            type: 'datetime',
        },
        // ─── Follow-Up Subsystem Tracking ───
        defineField({
            name: 'followUpStatus',
            title: 'Follow-Up Status',
            type: 'string',
            options: {
                list: [
                    { title: 'Pending Initial Touch', value: 'pending' },
                    { title: 'In Active Sequence', value: 'in_sequence' },
                    { title: 'Paused (User Active / Replied)', value: 'paused' },
                    { title: 'Completed (Converted / Paid)', value: 'converted' },
                    { title: 'Exhausted (Moved to Dormant)', value: 'exhausted' },
                    { title: 'Opted Out (Stopped)', value: 'opted_out' }
                ]
            },
            initialValue: 'pending'
        }),
        defineField({
            name: 'followUpTouchCount',
            title: 'Follow-Up Touch Count',
            type: 'number',
            initialValue: 0,
        }),
        defineField({
            name: 'lastFollowUpSentAt',
            title: 'Last Follow-Up Sent At',
            type: 'datetime',
        }),
        defineField({
            name: 'nextFollowUpScheduledAt',
            title: 'Next Follow-Up Scheduled At',
            type: 'datetime',
        }),
        defineField({
            name: 'lastStrategyUsed',
            title: 'Last Strategy Used',
            type: 'string',
        }),
        defineField({
            name: 'disqualificationReason',
            title: 'Disqualification / Opt-out Reason',
            type: 'string',
        }),
        // ─── Phase 3: Adaptive & Human Escalation Fields ───
        defineField({
            name: 'needsHumanEscalation',
            title: 'Needs Human Sales Escalation',
            type: 'boolean',
            initialValue: false,
        }),
        defineField({
            name: 'escalationReason',
            title: 'Escalation Reason',
            type: 'string',
        }),
        defineField({
            name: 'dormantReactivationCount',
            title: 'Dormant Reactivation Count',
            type: 'number',
            initialValue: 0,
        }),
        defineField({
            name: 'lastDormantReactivationAt',
            title: 'Last Dormant Reactivation At',
            type: 'datetime',
        }),
    ],
});