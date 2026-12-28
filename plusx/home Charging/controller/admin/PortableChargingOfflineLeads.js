import db, { startTransaction, commitTransaction, rollbackTransaction } from '../../../../config/indiadb.js';
import dotenv from 'dotenv';
import moment from 'moment';
import { mergeParam, asyncHandler, convertTo24HourFormat, formatDateInQuery, createNotification, pushNotification, deleteFile, formatDateTimeInQuery } from '../../../../utils.js';
import { queryDB, getPaginatedData, insertRecord, updateRecord } from '../../../../dbUtils.js';
import validateFields from "../../../../validation.js";
import generateUniqueId from 'generate-unique-id';
import emailQueue from '../../../../emailQueue.js';
import { tryCatchErrorHandler } from '../../../../middleware/errorHandler.js';
// import { sendAppDownloadWhatsAppOnceByMobile } from '../../whatsappService.js';
// import { makeInvoicePriceDetails } from '../driver/PortableChargerController.js';
// import { makeInvoicePriceDetails } from '../../../driver/controller/PortableChargerController.js';
import { taskQueue } from '../../../../taskQueue.js';
dotenv.config();

export function addTaskQ(fn) {
    try {
        return taskQueue.add(fn);
    } catch (e) { console.error('Error adding task to queue:', e); }
}
const RSA_OFFLINE_DEVICE_NAME = 'Admin Offline';
const RSA_OFFLINE_ADDED_FROM = 'POD Offline'; // future: 'CI Offline' for charger installation

const RSA_OFFLINE_STATUS_MAP = {
    'CNF': 'CNF',
    'CONFIRMED': 'CNF',
    'NC': 'NC',
    'NOT CONVERTED': 'NC',
    'NOTCONVERTED': 'NC',
    'NOT_CONVERTED': 'NC',
    'PU': 'PU',
    'COMPLETED': 'PU',
    'C': 'C',
    'CANCELLED': 'C',
    'CANCELED': 'C',
};

// Stored booking statuses: CNF confirmed, NC not converted (incomplete lead), PU completed, C cancelled.
const RSA_OFFLINE_STATUS_ALLOWED_MSG =
    'Invalid booking status. Allowed values are Confirmed (CNF), Not Converted (NC), Completed (PU), or Cancelled (C).';

const RSA_OFFLINE_NON_CONVERSION_REASONS = [
    'Price Concern',
    'Service Not Available',
    'Customer Not Interested',
    'Customer Unreachable',
    'Customer Will Book Later',
    'B2B Leads',
    'Other',
];

const RSA_OFFLINE_NON_CONVERSION_REASON_MSG =
    `Invalid reason_for_non_conversion. Allowed values are: ${RSA_OFFLINE_NON_CONVERSION_REASONS.join(', ')}.`;

const normalizeNonConversionReason = (value) => {
    const trimmed = String(value ?? '').trim();
    if (!trimmed) return null;
    const normalized = trimmed.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
    const match = RSA_OFFLINE_NON_CONVERSION_REASONS.find(
        (reason) => reason.toLowerCase() === normalized
    );
    return match || null;
};

const RSA_OFFLINE_BOOKING_TABLE = 'portable_charger_offline_booking';
const RSA_OFFLINE_HISTORY_TABLE = 'portable_charger_offline_order_history';
const RSA_OFFLINE_INVOICE_TABLE = 'portable_charger_offline_invoice';

// Request and invoice ids use the row auto-increment id so concurrent saves stay unique.
const buildOfflineRequestId = (rowId) => `PCBO-${String(rowId).padStart(3, '0')}`;
const buildOfflineInvoiceId = (rowId) => `INVPCO-${String(rowId).padStart(2, '0')}`;

// // Sends the app-download WhatsApp once per mobile for Completed bookings of new riders only.
// const sendOfflineBookingWhatsApp = async ({
//     isCompleted, isNewRider, request_id, customer_name, country_code, mobile_no, rider_id, logPrefix,
// }) => {
//     let whatsapp_status = 'not_applicable';
//     let whatsapp_campaign_id = null;

//     if (!isCompleted || !isNewRider) {
//         return { whatsapp_status, whatsapp_campaign_id };
//     }
//     try {
//         const whatsappResult = await sendAppDownloadWhatsAppOnceByMobile({
//             tableName: RSA_OFFLINE_BOOKING_TABLE,
//             recordIdField: 'request_id',
//             recordId: request_id,
//             customerName: customer_name,
//             countryCode: country_code || '+91',
//             mobile: mobile_no,
//             campaignName: `RSA_Offline_${request_id}`,
//         });
//         whatsapp_status = whatsappResult.status;
//         whatsapp_campaign_id = whatsappResult?.campaignId ?? null;
//     } catch (whatsappError) {
//         whatsapp_status = 'failed';
//         console.error(`[${logPrefix}] WhatsApp message failed:`, {
//             request_id,
//             rider_id,
//             isNewRider,
//             error: whatsappError.response?.data || whatsappError.message,
//         });
//     }
//     return { whatsapp_status, whatsapp_campaign_id };
// };

const toYesNo = (value) => ([true, 1, '1', 'true', 'yes', 'Yes', 'YES'].includes(value) ? 'Yes' : 'No');

const mapOfflineBookingStatus = (booking_status) => {
    const normalized = String(booking_status ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
    return normalized ? RSA_OFFLINE_STATUS_MAP[normalized] : undefined;
};

// "Is booking completed?" popup value — returns 'Yes' / 'No', or null when not sent / unrecognised.
const parseBookingCompletedFlag = (value) => {
    const normalized = String(value ?? '').trim().toLowerCase();
    if (['yes', 'true', '1'].includes(normalized)) return 'Yes';
    if (['no', 'false', '0'].includes(normalized)) return 'No';
    return null;
};

const toNullableText = (value) => {
    const trimmed = String(value ?? '').trim();
    return trimmed === '' ? null : trimmed;
};

// Van dropdown sends { value: pod_id, label: pod_name } — never stringify the whole object.
const resolveOfflineVanId = (podId) => {
    if (podId === null || podId === undefined) return null;

    if (typeof podId === 'object' && !Array.isArray(podId)) {
        const fromObject = podId.value ?? podId.pod_id ?? podId.podId ?? podId.van_id ?? podId.id;
        return toNullableText(fromObject);
    }

    const asText = toNullableText(podId);
    if (!asText) return null;
    if (asText === '[object Object]') return null;

    if (asText.startsWith('{') && asText.endsWith('}')) {
        try {
            const parsed = JSON.parse(asText);
            if (parsed && typeof parsed === 'object') {
                return resolveOfflineVanId(parsed);
            }
        } catch {
            // not JSON — use plain text as van id
        }
    }

    return asText;
};

const resolveOfflineVanIdFromRequest = ({ podId, pod_id, van_id, vanId } = {}) =>
    resolveOfflineVanId(podId ?? pod_id ?? van_id ?? vanId);

// Snapshot roadside van row for completed offline bookings (van_id + van_name + full van details).
const buildOfflineVanDataJson = async (vanPodId, connection = null) => {
    if (!vanPodId) return null;
    const van = await queryDB(`
        SELECT device_id, pod_id, pod_name 
        FROM pod_devices 
        WHERE pod_id = ? LIMIT 1`, [vanPodId], connection
    );
    if (!van) return null;
    return JSON.stringify({
        van_id: van.pod_id,
        van_name: van.pod_name,
        ...van,
    });
};

const parseOfflineVanDataField = (vanDataRaw) => {
    if (vanDataRaw === null || vanDataRaw === undefined || vanDataRaw === '') return null;
    if (typeof vanDataRaw === 'object') return vanDataRaw;
    try {
        return JSON.parse(vanDataRaw);
    } catch {
        return null;
    }
};

const isUnknownColumnError = (error, columnName) => {
    const msg = String(error?.message || error);
    return msg.includes('Unknown column') && msg.includes(columnName);
};

const insertOfflineBookingRow = async (baseColumns, baseValues, savedVanId, savedVanData, connection) => {
    try {
        return await insertRecord(
            RSA_OFFLINE_BOOKING_TABLE,
            [...baseColumns, 'van_id', 'van_data'],
            [...baseValues, savedVanId, savedVanData],
            connection
        );
    } catch (error) {
        if (isUnknownColumnError(error, 'van_data')) {
            return await insertRecord(
                RSA_OFFLINE_BOOKING_TABLE,
                [...baseColumns, 'van_id'],
                [...baseValues, savedVanId],
                connection
            );
        }
        if (isUnknownColumnError(error, 'van_id')) {
            return await insertRecord(RSA_OFFLINE_BOOKING_TABLE, baseColumns, baseValues, connection);
        }
        throw error;
    }
};

const updateRoadAssistanceBookingRow = async (updates, request_id) => {
    try {
        return await updateRecord('road_assistance', updates, ['request_id'], [request_id]);
    } catch (error) {
        if (isUnknownColumnError(error, 'van_data')) {
            const { van_data: _omit, ...rest } = updates;
            return await updateRecord('road_assistance', rest, ['request_id'], [request_id]);
        }
        if (isUnknownColumnError(error, 'van_id')) {
            const { van_id: _v, van_data: _d, ...rest } = updates;
            return await updateRecord('road_assistance', rest, ['request_id'], [request_id]);
        }
        throw error;
    }
};

const updateOfflineBookingRow = async (updates, request_id, connection) => {
    try {
        return await updateRecord(RSA_OFFLINE_BOOKING_TABLE, updates, ['request_id'], [request_id], connection);
    } catch (error) {
        if (isUnknownColumnError(error, 'van_data')) {
            const { van_data: _omit, ...rest } = updates;
            return await updateRecord(RSA_OFFLINE_BOOKING_TABLE, rest, ['request_id'], [request_id], connection);
        }
        throw error;
    }
};

// Lead Details are required only when booking is not completed and status is Not Converted (NC).
// When status moves off NC or the booking is completed, keep existing DB values (do not clear).
const resolveOfflineLeadDetails = ({
    orderStatus, isBookingNotCompleted, reason_for_non_conversion,
    lead_remarks, existingReason = null, existingLeadRemarks = null,
}) => {
    if (!isBookingNotCompleted || orderStatus !== 'NC') {
        return {
            reason_for_non_conversion: existingReason ?? null,
            lead_remarks: existingLeadRemarks ?? null,
        };
    }
    const reason = normalizeNonConversionReason(reason_for_non_conversion);
    if (!reason) {
        const missing = !String(reason_for_non_conversion ?? '').trim();
        return {
            error: missing
                ? 'reason_for_non_conversion is required when lead status is Not Converted.'
                : RSA_OFFLINE_NON_CONVERSION_REASON_MSG,
        };
    }
    return {
        reason_for_non_conversion: reason,
        lead_remarks: toNullableText(lead_remarks),
    };
};

const buildVehicleData = (vehicle_make, vehicle_model) =>
    [vehicle_make, vehicle_model].filter(Boolean).join(', ') || null;

const isMissingDate = (value) =>
    value === undefined || value === null || String(value).trim() === '' || String(value).includes('_');

const parseOfflineDate = (value) => {
    if (isMissingDate(value)) return null;
    const trimmed = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

    const parsed = moment(trimmed, [
        'YYYY-MM-DD HH:mm:ss',
        'YYYY-MM-DDTHH:mm:ss',
        'YYYY-MM-DDTHH:mm:ssZ',
        'DD-MM-YYYY',
        'DD/MM/YYYY',
        'DD-MM-YYYY HH:mm:ss',
    ], true);
    if (parsed.isValid()) return parsed.format('YYYY-MM-DD');

    const loose = moment(trimmed);
    return loose.isValid() ? loose.format('YYYY-MM-DD') : null;
};

const resolveOfflineDates = (booking_date, booking_completed_date, isCompleted) => {
    // booking_completed_date only applies to Completed (PU); Confirmed / Not Converted / Cancelled store null.
    const bookingDate = parseOfflineDate(booking_date);
    const completedDate = isCompleted ? parseOfflineDate(booking_completed_date) : null;

    if (!isMissingDate(booking_date) && !bookingDate) {
        return { error: 'Invalid booking_date.' };
    }
    if (isCompleted && !isMissingDate(booking_completed_date) && !completedDate) {
        return { error: 'Invalid booking_completed_date.' };
    }

    return { bookingDate, completedDate };
};

const resolveOfflineDriverIdFromRequest = ({ driver_id, rsa_id } = {}) =>
    toNullableText(driver_id) || toNullableText(rsa_id);


const resolveOfflineRsaDriver = async (
    driverId,
    driver_name,
    booking_completed_by,
    connection = null
) => {
    console.log('\n========== RESOLVE OFFLINE RSA DRIVER START ==========');

    try {
        console.log('[RSA DRIVER] Input parameters:', {
            driverId,
            driver_name,
            booking_completed_by,
            hasConnection: !!connection,
        });

        const completedByDriver = (
            driver_name || booking_completed_by || ''
        ).toString().trim() || null;

        console.log('[RSA DRIVER] Resolved driver name:', completedByDriver);

        if (!driverId) {
            console.log('[RSA DRIVER] No driver ID provided.');
            console.log('[RSA DRIVER] Returning without RSA lookup:', {
                rsa_id: null,
                driver_name: completedByDriver,
            });

            return {
                rsa_id: null,
                driver_name: completedByDriver
            };
        }

        console.log('[RSA DRIVER] Fetching RSA driver details:', {
            driverId,
            booking_type: 'Mobile EV Charging',
        });

        const rsa = await queryDB(
            `SELECT rsa_id, rsa_name
             FROM rsa
             WHERE rsa_id = ?
             AND booking_type = ?
             LIMIT 1`,
            [driverId, 'Mobile EV Charging'],
            connection
        );

        console.log('[RSA DRIVER] Database query result:', rsa);

        if (!rsa || (Array.isArray(rsa) && rsa.length === 0)) {
            console.log('[RSA DRIVER] No matching RSA driver found:', driverId);
            console.log('========== RESOLVE OFFLINE RSA DRIVER END ==========\n');

            return null;
        }

        // Support both array and single-object query results.
        const rsaDetails = Array.isArray(rsa) ? rsa[0] : rsa;

        console.log('[RSA DRIVER] RSA driver details:', {
            rsa_id: rsaDetails.rsa_id,
            rsa_name: rsaDetails.rsa_name,
        });

        const result = {
            rsa_id: rsaDetails.rsa_id,
            driver_name: completedByDriver || rsaDetails.rsa_name,
        };

        console.log('[RSA DRIVER] Final resolved driver:', result);
        console.log('========== RESOLVE OFFLINE RSA DRIVER END ==========\n');

        return result;

    } catch (error) {
        console.error('[RSA DRIVER] Error resolving RSA driver:', error);
        console.error('[RSA DRIVER] Error message:', error.message);
        console.error('[RSA DRIVER] Error stack:', error.stack);

        console.log('========== RESOLVE OFFLINE RSA DRIVER FAILED ==========\n');

        throw error;
    }
};

const RSA_OFFLINE_PROOF_FOLDER = 'pod-offline-proof';
const RIDER_EMAIL_CONFLICT_MSG = 'Email already exists';

// Finds a rider by mobile or creates one; returns emailConflict when that email belongs to another mobile.
const findOrCreateRiderByMobile = async ({
    mobile,
    country_code,
    customer_name,
    email,
    city,
    state,
}, connection = null) => {
    const existing = await queryDB(
        `SELECT rider_id FROM riders WHERE rider_mobile = ? LIMIT 1`,
        [mobile],
        connection
    );

    const riderEmail = email || null;
    if (riderEmail) {
        const emailTaken = await queryDB(
            `SELECT rider_id FROM riders WHERE rider_email = ? AND rider_id != ? LIMIT 1`,
            [riderEmail, existing?.rider_id || ''],
            connection
        );
        if (emailTaken?.rider_id) {
            return { emailConflict: true };
        }
    }

    if (existing?.rider_id) {
        return { rider_id: existing.rider_id, isNewRider: false };
    }

    const nameParts = String(customer_name || '').trim().split(/\s+/).filter(Boolean);
    const firstName = nameParts[0] || 'Customer';
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : '';

    try {
        const insert = await insertRecord('riders', [
            'rider_id', 'rider_name', 'last_name', 'rider_email', 'country_code',
            'rider_mobile', 'city', 'state', 'status', 'added_from',
        ], [
            'ER', firstName, lastName, riderEmail, country_code || '+91',
            mobile, city || null, state || null, 0, RSA_OFFLINE_ADDED_FROM,
        ], connection);

        if (!insert?.insertId) {
            throw new Error('Failed to create rider for offline booking');
        }

        const riderId = 'ER' + String(insert.insertId).padStart(4, '0');
        await updateRecord('riders', { rider_id: riderId }, ['id'], [insert.insertId], connection);
        return { rider_id: riderId, isNewRider: true };
    } catch (error) {
        // Concurrent create for same mobile — re-read and use that rider_id.
        const raced = await queryDB(
            `SELECT rider_id FROM riders WHERE rider_mobile = ? LIMIT 1`,
            [mobile],
            connection
        );
        if (raced?.rider_id) {
            return { rider_id: raced.rider_id, isNewRider: false };
        }
        throw error;
    }
};

const RIDER_LOOKUP_COLUMNS =
    'rider_id, rider_name, last_name, rider_email, country_code, rider_mobile';

// Lookup only — "booking not completed" never creates a rider. Prefer mobile, then email.
const findRiderDetailsByMobileOrEmail = async (mobile, email, connection = null) => {
    if (mobile) {
        const byMobile = await queryDB(
            `SELECT ${RIDER_LOOKUP_COLUMNS} FROM riders WHERE rider_mobile = ? LIMIT 1`,
            [mobile],
            connection
        );
        if (byMobile) return byMobile;
    }
    if (email) {
        return queryDB(
            `SELECT ${RIDER_LOOKUP_COLUMNS} FROM riders WHERE rider_email = ? LIMIT 1`,
            [email],
            connection
        );
    }
    return null;
};

const buildRiderCustomerName = (rider) => {
    if (!rider) return null;
    const name = [rider.rider_name, rider.last_name].filter(Boolean).join(' ').trim();
    return name || null;
};

// Prefer existing request values; fill empty name / city / state (and missing contact) from riders.
const applyRiderDefaultsForIncompleteBooking = ({
    customer_name,
    city,
    state,
    mobile_no,
    email_id,
    country_code,
}, rider) => {
    if (!rider) {
        return {
            rider_id: null,
            customer_name: toNullableText(customer_name),
            city: toNullableText(city),
            state: toNullableText(state),
            mobile_no: mobile_no || null,
            email_id: email_id || null,
            country_code: country_code || '+91',
        };
    }

    return {
        rider_id: rider.rider_id,
        customer_name: toNullableText(customer_name) || buildRiderCustomerName(rider),
        city: toNullableText(city) || rider.city || null,
        state: toNullableText(state) || rider.state || null,
        mobile_no: mobile_no || rider.rider_mobile || null,
        email_id: email_id || rider.rider_email || null,
        country_code: country_code || rider.country_code || '+91',
    };
};

// Attach earlier "booking not completed" bookings (saved without a rider) to a newly created rider.
const linkUnassignedOfflineBookings = async (rider_id, mobile, email, connection) => {
    if (mobile) {
        await connection.execute(
            `UPDATE ${RSA_OFFLINE_HISTORY_TABLE} AS h
            JOIN ${RSA_OFFLINE_BOOKING_TABLE} AS b ON b.request_id = h.order_id
            SET h.rider_id = ?
            WHERE b.mobile_no = ? AND b.rider_id IS NULL AND h.rider_id IS NULL`, [rider_id, mobile]
        );
        await connection.execute(
            `UPDATE ${RSA_OFFLINE_INVOICE_TABLE} AS inv
            JOIN ${RSA_OFFLINE_BOOKING_TABLE} AS b ON b.request_id = inv.request_id
            SET inv.rider_id = ?
            WHERE b.mobile_no = ? AND b.rider_id IS NULL AND inv.rider_id IS NULL`, [rider_id, mobile]
        );
        await connection.execute(
            `UPDATE ${RSA_OFFLINE_BOOKING_TABLE} SET rider_id = ? WHERE mobile_no = ? AND rider_id IS NULL`, [rider_id, mobile]
        );
    }
    if (email) {
        await connection.execute(`
            UPDATE ${RSA_OFFLINE_HISTORY_TABLE} AS h
            JOIN ${RSA_OFFLINE_BOOKING_TABLE} AS b ON b.request_id = h.order_id
            SET h.rider_id = ?
            WHERE b.email_id = ? AND b.rider_id IS NULL AND h.rider_id IS NULL`, [rider_id, email]
        );
        await connection.execute(
            `UPDATE ${RSA_OFFLINE_INVOICE_TABLE} AS inv
            JOIN ${RSA_OFFLINE_BOOKING_TABLE} AS b ON b.request_id = inv.request_id
            SET inv.rider_id = ?
            WHERE b.email_id = ? AND b.rider_id IS NULL AND inv.rider_id IS NULL`, [rider_id, email]
        );
        await connection.execute(
            `UPDATE ${RSA_OFFLINE_BOOKING_TABLE} SET rider_id = ? WHERE email_id = ? AND rider_id IS NULL`, [rider_id, email]
        );
    }
};

const parsePriceDetails = (value) => {
    if (!value) return {};
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(value) || {};
    } catch {
        return {};
    }
};

// Shared offline booking payload. The dedicated offline details API and the main booking details API both use it.
const loadOfflineBookingDetails = async (request_id) => {
    const booking = await queryDB(`
        SELECT
            b.request_id,
            b.rider_id,
            b.is_booking_completed,
            ${formatDateTimeInQuery(['b.created_at'])},

            DATE_FORMAT(b.booking_date, '%Y-%m-%d') AS booking_date,
            DATE_FORMAT(b.booking_completed_date, '%Y-%m-%d') AS booking_completed_date,

            b.customer_name AS name,
            b.mobile_no AS contact_no,
            b.email_id AS email,
            b.country_code,

            b.order_status,
            b.address AS pickup_address,
            b.city,
            b.state,
            b.location_link,

            b.vehicle_data,
            b.battery_level,
            b.jump_start_required,

            b.price,
            b.booking_price,
            b.mode_of_payment,
            b.rsa_id,
            b.van_id,
            b.proof_of_transaction,
            b.service_terms_condition,

            b.cancellation_remarks,
            b.cancelled_by,

            b.reason_for_non_conversion,
            b.lead_remarks,

            (
                SELECT h.driver_name
                FROM ${RSA_OFFLINE_HISTORY_TABLE} AS h
                WHERE h.order_id COLLATE utf8mb4_unicode_ci =
                      b.request_id COLLATE utf8mb4_unicode_ci
                ORDER BY h.id DESC
                LIMIT 1
            ) AS driver_name,

            r.rsa_name,
            r.country_code AS driver_country_code,
            r.mobile AS driver_mobile_no,

            inv.invoice_id,
            COALESCE(b.payment_status, inv.payment_status) AS payment_status,

            JSON_UNQUOTE(
                JSON_EXTRACT(b.van_data, '$.van_name')
            ) AS van_name,

            JSON_UNQUOTE(
                JSON_EXTRACT(b.package_data, '$.package_name')
            ) AS package_name,

            JSON_UNQUOTE(
                JSON_EXTRACT(b.package_data, '$.package_id')
            ) AS package_id,

            JSON_UNQUOTE(
                JSON_EXTRACT(b.package_data, '$.description')
            ) AS package_description,

            JSON_UNQUOTE(
                JSON_EXTRACT(b.package_data, '$.service_fee')
            ) AS package_service_fee,

            JSON_UNQUOTE(
                JSON_EXTRACT(b.package_data, '$.charging_capacity')
            ) AS package_charging_capacity

        FROM ${RSA_OFFLINE_BOOKING_TABLE} AS b

        LEFT JOIN ${RSA_OFFLINE_INVOICE_TABLE} AS inv
            ON inv.request_id COLLATE utf8mb4_unicode_ci =
               b.request_id COLLATE utf8mb4_unicode_ci

        LEFT JOIN rsa AS r
            ON r.rsa_id COLLATE utf8mb4_unicode_ci =
               b.rsa_id COLLATE utf8mb4_unicode_ci

        WHERE b.request_id = ?
        LIMIT 1
    `, [request_id]);

    if (!booking) return null;

    const [history] = await db.execute(`
        SELECT
            order_status,
            driver_name,
            rsa_id,
            remarks,
            ${formatDateTimeInQuery(['created_at'])}
        FROM ${RSA_OFFLINE_HISTORY_TABLE}
        WHERE order_id = ?
        ORDER BY id ASC
    `, [request_id]);

    // Vehicle data is stored as "Make, Model"
    // Separate it for the edit form dropdowns.
    const [vehicleMake = null, ...vehicleModelParts] = String(
        booking.vehicle_data || ''
    )
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);

    const driverContact = [
        booking.driver_country_code,
        booking.driver_mobile_no
    ]
        .filter(Boolean)
        .join('-');

    booking.price = Number(booking.price || 0).toFixed(2);
    booking.vehicle_make = vehicleMake;
    booking.vehicle_model = vehicleModelParts.join(', ') || null;
    booking.mobile_no = booking.contact_no;
    booking.booking_source = 'Offline';

    booking.rsa_data = [
        booking.rsa_name,
        driverContact
    ]
        .filter(Boolean)
        .join(',');

    booking.current_percent = booking.battery_level;
    booking.imageUrl = `${process.env.DIR_UPLOADS}${RSA_OFFLINE_PROOF_FOLDER}/`;
    booking.proof_of_transaction_url = booking.proof_of_transaction
        ? `${process.env.DIR_UPLOADS}${RSA_OFFLINE_PROOF_FOLDER}/${booking.proof_of_transaction}`
        : null;

    booking.service_terms_condition_url = booking.service_terms_condition
        ? `${process.env.DIR_UPLOADS}${RSA_OFFLINE_PROOF_FOLDER}/${booking.service_terms_condition}`
        : null;

    booking.booking_completed_by = booking.driver_name;

    if (booking.is_booking_completed === 'No') {
        booking.lead_status = booking.order_status;
    }
    return { booking, history };
};

export const offlinePODBookingData = asyncHandler(async (req, resp) => {
    try {
        const { request_id } = req.body;
        if (!request_id) {
            return resp.json({
                status: 0,
                code: 400,
                message: ['Booking ID is required.']
            });
        }
        const offline = await loadOfflineBookingDetails(request_id);
        if (!offline) {
            return resp.json({
                status: 0,
                code: 404,
                message: ['Booking not found.']
            });
        }

        return resp.json({
            status: 1,
            code: 200,
            message: ['Offline booking details fetched successfully!'],
            data: {
                booking: offline.booking,
                history: offline.history,
                feedBack: null,
                non_conversion_reason_options: RSA_OFFLINE_NON_CONVERSION_REASONS,
            },
        });
    } catch (error) {
        console.error('Error fetching offline booking details:', error);
        return resp.json({
            status: 0,
            code: 500,
            message: ['Error fetching offline booking details'],
        });
    }
});

export const offlinePODBookingList = asyncHandler(async (req, resp) => {
    const {
        start_date,
        end_date,
        booking_start_date,
        booking_end_date,
        booking_completed_start_date,
        booking_completed_end_date,
        search_text = '',
        status,
        reason_for_non_conversion,
        page_no,
        rowSelected,
    } = req.body;

    const whereFields = [];
    const whereValues = [];
    const whereOperators = [];

    if (status) {
        const orderStatus = mapOfflineBookingStatus(status);

        if (orderStatus) {
            whereFields.push('order_status');
            whereValues.push(orderStatus);
            whereOperators.push('=');
        }
    }

    const nonConversionFilter = normalizeNonConversionReason(
        reason_for_non_conversion
    );

    if (reason_for_non_conversion) {
        if (!nonConversionFilter) {
            return resp.json({
                status: 0,
                code: 422,
                message: [RSA_OFFLINE_NON_CONVERSION_REASON_MSG]
            });
        }

        whereFields.push('reason_for_non_conversion');
        whereValues.push(nonConversionFilter);
        whereOperators.push('=');
    }

    // Created date filter
    if (start_date && end_date) {
        const start = moment(
            `${start_date} 00:00:01`,
            "YYYY-MM-DD HH:mm:ss"
        )
            .subtract(4, "hours")
            .format("YYYY-MM-DD HH:mm:ss");

        const end = moment(end_date, "YYYY-MM-DD")
            .format("YYYY-MM-DD") + ' 19:59:59';

        whereFields.push('created_at', 'created_at');
        whereValues.push(start, end);
        whereOperators.push('>=', '<=');
    }

    // Booking date filter
    if (booking_start_date && booking_end_date) {
        whereFields.push('booking_date', 'booking_date');

        whereValues.push(
            moment(booking_start_date, 'YYYY-MM-DD').format('YYYY-MM-DD'),
            moment(booking_end_date, 'YYYY-MM-DD').format('YYYY-MM-DD')
        );

        whereOperators.push('>=', '<=');
    }

    // Booking completed date filter
    if (booking_completed_start_date && booking_completed_end_date) {
        whereFields.push(
            'booking_completed_date',
            'booking_completed_date'
        );

        whereValues.push(
            moment(booking_completed_start_date, 'YYYY-MM-DD').format('YYYY-MM-DD'),
            moment(booking_completed_end_date, 'YYYY-MM-DD').format('YYYY-MM-DD')
        );

        whereOperators.push('>=', '<=');
    }

    // Fetch paginated offline RSA bookings
    const result = await getPaginatedData({
        tableName: RSA_OFFLINE_BOOKING_TABLE,

        columns: `
            request_id,
            rider_id,
            is_booking_completed,
            customer_name AS name,
            mobile_no AS contact_no,
            country_code,
            address AS pickup_address,
            state,
            city,
            location_link,
            vehicle_data,
            battery_level,
            jump_start_required,
            rsa_id,

            (
                SELECT h.driver_name
                FROM ${RSA_OFFLINE_HISTORY_TABLE} AS h
                WHERE
                    h.order_id COLLATE utf8mb4_unicode_ci =
                    ${RSA_OFFLINE_BOOKING_TABLE}.request_id COLLATE utf8mb4_unicode_ci
                ORDER BY h.id DESC
                LIMIT 1
            ) AS driver_name,

            (
                SELECT r.rsa_name
                FROM rsa AS r
                WHERE
                    r.rsa_id COLLATE utf8mb4_unicode_ci =
                    ${RSA_OFFLINE_BOOKING_TABLE}.rsa_id COLLATE utf8mb4_unicode_ci
                LIMIT 1
            ) AS rsa_name,

            price,
            order_status,
            payment_status,
            mode_of_payment,
            transaction_id,
            proof_of_transaction,
            service_terms_condition,

            DATE_FORMAT(booking_date, '%Y-%m-%d') AS booking_date,

            DATE_FORMAT(
                booking_completed_date,
                '%Y-%m-%d'
            ) AS booking_completed_date,

            cancellation_remarks,
            cancelled_by,
            reason_for_non_conversion,
            lead_remarks,

            ${formatDateTimeInQuery(['created_at'])},

            (
                SELECT inv.invoice_id
                FROM ${RSA_OFFLINE_INVOICE_TABLE} AS inv
                WHERE
                    inv.request_id COLLATE utf8mb4_unicode_ci =
                    ${RSA_OFFLINE_BOOKING_TABLE}.request_id COLLATE utf8mb4_unicode_ci
                LIMIT 1
            ) AS invoice_id
        `,

        liveSearchFields: [
            'request_id',
            'customer_name',
            'mobile_no'
        ],

        liveSearchTexts: [
            search_text,
            search_text,
            search_text
        ],

        sortColumn: 'id',
        sortOrder: 'DESC',

        page_no,
        limit: rowSelected || 10,

        whereField: whereFields,
        whereValue: whereValues,
        whereOperator: whereOperators
    });

    return resp.json({
        status: 1,
        code: 200,
        message: [
            "Offline Mobile EV Charging booking list fetched successfully!"
        ],
        data: result.data,
        total_page: result.totalPage,
        total: result.total,
        non_conversion_reason_options: RSA_OFFLINE_NON_CONVERSION_REASONS,
    });
});

// Looks up an existing rider by mobile, then email, to autofill the offline RSA add form.
export const offlinePODRiderLookup = asyncHandler(async (req, resp) => {
    const { mobile_no, email_id, emailId, country_code } = mergeParam(req);
    const mobileNo = toNullableText(mobile_no);
    const email = toNullableText(email_id || emailId);

    if (!mobileNo && !email) {
        return resp.json({ status: 0, code: 422, message: ['mobile_no or email_id is required.'] });
    }
    if (email) {
        const { isValid: emailValid, errors: emailErrors } = validateFields(
            { email_id: email },
            { email_id: ['email'] }
        );
        if (!emailValid) {
            return resp.json({ status: 0, code: 422, message: emailErrors });
        }
    }

    const rider = await findRiderDetailsByMobileOrEmail(mobileNo, email);
    if (!rider) {
        return resp.json({
            status: 1,
            code: 200,
            message: ['Rider not found.'],
            found: 0,
            data: null,
        });
    }

    return resp.json({
        status: 1,
        code: 200,
        message: ['Rider found.'],
        found: 1,
        data: {
            rider_id: rider.rider_id,
            customer_name: buildRiderCustomerName(rider),
            city: rider.city || null,
            state: rider.state || null,
            mobile_no: rider.rider_mobile || null,
            email_id: rider.rider_email || null,
            country_code: rider.country_code || country_code || '+91',
        },
    });
});



export const addOfflinePODBooking = asyncHandler(async (req, resp) => {
    console.log('\n========== ADD OFFLINE POD BOOKING START ==========');

    const {
        customer_name,
        mobile_no,
        email_id,
        emailId,
        country_code = '+91',
        location_link,
        address,
        city = null,
        state = null,
        price = 0,
        vehicle_make,
        vehicle_model,
        battery_level,
        jump_start_required,
        payment_status,
        mode_of_payment,
        transaction_id,
        booking_status,
        lead_status = null,
        driver_name = null,
        booking_completed_by = null,
        driver_id = null,
        rsa_id = null,
        booking_date = null,
        booking_completed_date = null,
        cancellation_remarks = null,
        is_booking_completed,
        reason_for_non_conversion = null,
        lead_remarks = null,
        podId = null,
        van_id = null,
        vanId = null,
        pod_id = null,
        package_id = null
    } = mergeParam(req);

    console.log('[ADD POD BOOKING] Request body:', req.body);
    console.log('[ADD POD BOOKING] Merged request parameters:', mergeParam(req));

    console.log('[ADD POD BOOKING] Uploaded files:', {
        proof_of_transaction:
            req.files?.['proof_of_transaction']?.[0]?.filename || null,
        service_terms_condition:
            req.files?.['service_terms_condition']?.[0]?.filename || null,
    });

    const proofOfTransaction =
        req.files?.['proof_of_transaction']?.[0]?.filename || null;

    const serviceTermsCondition =
        req.files?.['service_terms_condition']?.[0]?.filename || null;

    const email = toNullableText(email_id || emailId);
    const mobileNo = toNullableText(mobile_no);

    console.log('[ADD POD BOOKING] Normalized customer details:', {
        email,
        mobileNo,
        country_code,
        customer_name,
    });

    // Booking completion
    const bookingCompleted =
        parseBookingCompletedFlag(is_booking_completed) || 'Yes';

    const isBookingNotCompleted = bookingCompleted === 'No';

    console.log('[ADD POD BOOKING] Booking completion details:', {
        is_booking_completed,
        bookingCompleted,
        isBookingNotCompleted,
    });

    // Incomplete booking validation
    if (isBookingNotCompleted) {

        console.log('[ADD POD BOOKING] Booking is NOT completed.');

        if (!mobileNo && !email) {
            return resp.json({
                status: 0,
                code: 422,
                message: ['mobile_no or email_id is required.']
            });
        }

    } else {

        console.log('[ADD POD BOOKING] Booking is completed. Running full validation.');

        const { isValid, errors } = validateFields(
            {
                ...mergeParam(req),
                mobile_no: mobileNo,
                email_id: email,
            },
            {
                customer_name: ['required'],
                mobile_no: ['required'],
                email_id: ['required'],
                city: ['required'],
                state: ['required'],
                location_link: ['required'],
                address: ['required'],
                price: ['required'],
                booking_status: ['required'],
                vehicle_make: ['required'],
                vehicle_model: ['required'],
            }
        );

        if (!isValid) {
            console.log('[ADD POD BOOKING] Validation failed:', errors);

            return resp.json({
                status: 0,
                code: 422,
                message: errors
            });
        }
    }

    // Package validation
    if (bookingCompleted === 'Yes' && !package_id) {
        return resp.json({
            status: 0,
            code: 422,
            message: ['Package is required!']
        });
    }

    // Booking status
    const statusInput =
        toNullableText(booking_status || lead_status) ||
        (isBookingNotCompleted ? 'NC' : '');

    const orderStatus = mapOfflineBookingStatus(statusInput);

    console.log('[ADD POD BOOKING] Status mapping:', {
        booking_status,
        lead_status,
        statusInput,
        orderStatus,
    });

    if (!orderStatus) {
        return resp.json({
            status: 0,
            code: 422,
            message: [RSA_OFFLINE_STATUS_ALLOWED_MSG]
        });
    }

    if (!isBookingNotCompleted && orderStatus === 'NC') {
        return resp.json({
            status: 0,
            code: 422,
            message: [
                'Not Converted (NC) is only allowed when booking is not completed. Use Confirmed (CNF), Completed (PU), or Cancelled (C).'
            ]
        });
    }

    // Booking status flags
    const isCompleted = orderStatus === 'PU';
    const isCancelled = orderStatus === 'C';

    const cancellationRemarks = isCancelled
        ? toNullableText(cancellation_remarks)
        : null;

    if (isCancelled && !cancellationRemarks && !isBookingNotCompleted) {
        return resp.json({
            status: 0,
            code: 422,
            message: [
                'cancellation_remarks is required when booking status is Cancelled.'
            ]
        });
    }

    // Lead details
    const {
        error: leadDetailsError,
        reason_for_non_conversion: savedNonConversionReason,
        lead_remarks: savedLeadRemarks,
    } = resolveOfflineLeadDetails({
        orderStatus,
        isBookingNotCompleted,
        reason_for_non_conversion,
        lead_remarks,
    });

    if (leadDetailsError) {
        return resp.json({
            status: 0,
            code: 422,
            message: [leadDetailsError]
        });
    }

    // Service terms validation
    if ((!isBookingNotCompleted || isCompleted) && !serviceTermsCondition) {
        return resp.json({
            status: 0,
            code: 422,
            message: ['Service Terms & Condition is required.']
        });
    }

    const cancelledBy = isCancelled ? 'Admin' : null;

    // Booking dates
    const {
        error: dateError,
        bookingDate,
        completedDate
    } = resolveOfflineDates(
        booking_date,
        booking_completed_date,
        isCompleted
    );

    if (dateError) {
        return resp.json({
            status: 0,
            code: 422,
            message: [dateError]
        });
    }

    // Driver ID
    const selectedDriverId = resolveOfflineDriverIdFromRequest({
        driver_id,
        rsa_id
    });

    if (isCompleted && !selectedDriverId) {
        return resp.json({
            status: 0,
            code: 422,
            message: [
                'rsa_id (driver) is required when booking status is Completed (PU).'
            ]
        });
    }

    // Van ID
    const resolvedVanId = resolveOfflineVanIdFromRequest({
        podId,
        pod_id,
        van_id,
        vanId
    });

    if (isCompleted && !resolvedVanId) {
        return resp.json({
            status: 0,
            code: 422,
            message: [
                'Van ID (podId) is required when booking status is Completed (PU).'
            ]
        });
    }

    // Prepare booking values
    const bookingPrice =
        toNullableText(price) === null ? 0 : Number(price);

    const batteryLevel =
        toNullableText(battery_level) === null ? 0 : battery_level;

    const jumpStart = toYesNo(jump_start_required);

    const vehicleData = buildVehicleData(
        vehicle_make,
        vehicle_model
    );

    const modeOfPayment = isCancelled
        ? null
        : (mode_of_payment || null);

    const savedVanId = isBookingNotCompleted
        ? null
        : resolvedVanId;

    console.log('[ADD POD BOOKING] Prepared booking values:', {
        bookingPrice,
        batteryLevel,
        jumpStart,
        vehicleData,
        modeOfPayment,
        savedVanId,
    });

    // =========================================================
    // FETCH PACKAGE DETAILS
    // =========================================================

    let packageData = null;

    if (package_id) {
        console.log(
            '[ADD POD BOOKING] Fetching package details:',
            package_id
        );

        try {
            const packageQuery = `
                SELECT
                    package_id,
                    package_name,
                    charging_capacity,
                    price_per_unit,
                    service_fee,
                    description
                FROM home_ev_charging_packages
                WHERE package_id = ?
                    AND status = 1
                    AND is_deleted = 0
            `;

            const packageObj = await queryDB(
                packageQuery,
                [package_id]
            );

            console.log(
                '[ADD POD BOOKING] Package query result:',
                packageObj
            );

            if (!packageObj || packageObj.length === 0) {
                console.log(
                    '[ADD POD BOOKING] Invalid package:',
                    package_id
                );

                return resp.json({
                    status: 0,
                    code: 422,
                    message: ['Invalid package selected.']
                });
            }

            packageData = JSON.stringify(packageObj);

            console.log(
                '[ADD POD BOOKING] Prepared package data:',
                packageData
            );

        } catch (packageError) {
            console.error(
                '[ADD POD BOOKING] Package query failed:',
                packageError
            );

            throw packageError;
        }
    }

    let connection;

    try {
        console.log('[ADD POD BOOKING] Starting database transaction.');

        connection = await startTransaction();

        // Resolve RSA driver
        const driverInfo = await resolveOfflineRsaDriver(
            selectedDriverId,
            driver_name,
            booking_completed_by,
            connection
        );

        if (driverInfo === null) {
            await rollbackTransaction(connection);
            connection = null;

            return resp.json({
                status: 0,
                code: 422,
                message: ['Invalid RSA driver selected.']
            });
        }

        // Resolve van data
        const savedVanData = isBookingNotCompleted
            ? null
            : await buildOfflineVanDataJson(
                savedVanId,
                connection
            );

        if (isCompleted && savedVanId && !savedVanData) {
            await rollbackTransaction(connection);
            connection = null;

            return resp.json({
                status: 0,
                code: 422,
                message: ['Invalid van selected.']
            });
        }

        // Rider/customer details
        let rider_id = null;
        let isNewRider = false;

        let savedCustomerName = toNullableText(customer_name);
        let savedCity = toNullableText(city);
        let savedState = toNullableText(state);
        let savedMobileNo = mobileNo;
        let savedEmail = email;
        let savedCountryCode = country_code || '+91';

        // Incomplete booking: only find existing rider
        if (isBookingNotCompleted) {

            const existingRider =
                await findRiderDetailsByMobileOrEmail(
                    mobileNo,
                    email,
                    connection
                );

            const filled = applyRiderDefaultsForIncompleteBooking(
                {
                    customer_name: savedCustomerName,
                    city: savedCity,
                    state: savedState,
                    mobile_no: savedMobileNo,
                    email_id: savedEmail,
                    country_code: savedCountryCode,
                },
                existingRider
            );

            rider_id = filled.rider_id;
            savedCustomerName = filled.customer_name;
            savedCity = filled.city;
            savedState = filled.state;
            savedMobileNo = filled.mobile_no;
            savedEmail = filled.email_id;
            savedCountryCode = filled.country_code;

        } else {

            // Completed booking: find or create rider
            const riderResult = await findOrCreateRiderByMobile(
                {
                    mobile: mobileNo,
                    country_code: country_code || '+91',
                    customer_name,
                    email,
                    city,
                    state,
                },
                connection
            );

            if (riderResult.emailConflict) {
                await rollbackTransaction(connection);
                connection = null;

                return resp.json({
                    status: 0,
                    code: 422,
                    message: [RIDER_EMAIL_CONFLICT_MSG]
                });
            }

            ({ rider_id, isNewRider } = riderResult);

            if (isNewRider) {
                await linkUnassignedOfflineBookings(
                    rider_id,
                    mobileNo,
                    email,
                    connection
                );
            }
        }

        // Temporary request ID
        const temporaryRequestId =
            `PCBO-${generateUniqueId({ length: 12 })}`;

        console.log(
            '[ADD POD BOOKING] Generated temporary request ID:',
            temporaryRequestId
        );

        // Insert offline booking
        const insert = await insertOfflineBookingRow(
            [
                'request_id',
                'rider_id',
                'is_booking_completed',
                'customer_name',
                'mobile_no',
                'email_id',
                'country_code',
                'location_link',
                'address',
                'city',
                'state',
                'price',
                'jump_start_required',
                'battery_level',
                'vehicle_data',
                'booking_price',
                'order_status',
                'payment_status',
                'mode_of_payment',
                'rsa_id',
                'transaction_id',
                'proof_of_transaction',
                'service_terms_condition',
                'booking_date',
                'booking_completed_date',
                'cancellation_remarks',
                'cancelled_by',
                'reason_for_non_conversion',
                'lead_remarks',
                'package_data'
            ],
            [
                temporaryRequestId,
                rider_id,
                bookingCompleted,
                savedCustomerName,
                savedMobileNo,
                savedEmail,
                savedCountryCode,
                location_link || null,
                toNullableText(address),
                savedCity,
                savedState,
                bookingPrice,
                jumpStart,
                batteryLevel,
                vehicleData,
                bookingPrice,
                orderStatus,
                payment_status || 'Pending',
                modeOfPayment,
                driverInfo.rsa_id,
                transaction_id || null,
                proofOfTransaction,
                serviceTermsCondition,
                bookingDate,
                completedDate,
                cancellationRemarks,
                cancelledBy,
                savedNonConversionReason,
                savedLeadRemarks,
                packageData
            ],
            savedVanId,
            savedVanData,
            connection
        );

        console.log('[ADD POD BOOKING] Booking insert result:', insert);

        if (insert.affectedRows === 0) {
            await rollbackTransaction(connection);
            connection = null;

            return resp.json({
                status: 0,
                code: 500,
                message: [
                    'Failed to create offline booking. Please try again.'
                ]
            });
        }

        // Background task
        addTaskQ(async () => {

            console.log('[ADD POD BOOKING TASK] Background task started.');

            const request_id = buildOfflineRequestId(insert.insertId);

            await updateRecord(
                RSA_OFFLINE_BOOKING_TABLE,
                { request_id },
                ['id'],
                [insert.insertId],
                connection
            );

            let invoice_id = null;

            // Create invoice for completed booking
            if (isCompleted) {

                const temporaryInvoiceId =
                    `TMP-${generateUniqueId({ length: 12 })}`;

                const invoiceInsert = await insertRecord(
                    RSA_OFFLINE_INVOICE_TABLE,
                    [
                        'invoice_id',
                        'request_id',
                        'rider_id',
                        'amount',
                        'transaction_id',
                        'payment_status',
                        'invoice_date',
                    ],
                    [
                        temporaryInvoiceId,
                        request_id,
                        rider_id,
                        bookingPrice,
                        transaction_id || null,
                        payment_status || 'Pending',
                        moment().format('YYYY-MM-DD HH:mm:ss'),
                    ],
                    connection
                );

                if (invoiceInsert.affectedRows === 0) {
                    throw new Error(
                        'Failed to create offline RSA invoice.'
                    );
                }

                invoice_id = buildOfflineInvoiceId(
                    invoiceInsert.insertId
                );

                await updateRecord(
                    RSA_OFFLINE_INVOICE_TABLE,
                    { invoice_id },
                    ['id'],
                    [invoiceInsert.insertId],
                    connection
                );
            }

            // Insert booking history
            await insertRecord(
                RSA_OFFLINE_HISTORY_TABLE,
                [
                    'order_id',
                    'rider_id',
                    'driver_name',
                    'rsa_id',
                    'order_status',
                    'remarks',
                ],
                [
                    request_id,
                    rider_id,
                    driverInfo.driver_name,
                    driverInfo.rsa_id,
                    orderStatus,
                    cancellationRemarks,
                ],
                connection
            );

            await commitTransaction(connection);
            connection = null;

            console.log(
                '[ADD POD BOOKING TASK] Transaction committed successfully.'
            );

            console.log(
                '[ADD POD BOOKING TASK] Invoice ID:',
                invoice_id
            );
        });

        console.log(
            '[ADD POD BOOKING] Offline booking added successfully.'
        );

        return resp.json({
            status: 1,
            code: 200,
            message: ['Offline booking added successfully!'],
        });

    } catch (error) {

        console.error('[ADD POD BOOKING] Error occurred:', error);

        if (connection) {
            await rollbackTransaction(connection);
            connection = null;
        }

        console.error('[addOfflinePODBooking] error:', error);

        return resp.json({
            status: 0,
            code: 500,
            message: [
                'Failed to add offline RSA booking.'
            ]
        });

    } finally {

        console.log(
            '========== ADD OFFLINE POD BOOKING END ==========\n'
        );
    }
});



export const editOfflinePODBooking = asyncHandler(async (req, resp) => {
    const {
        request_id, customer_name, mobile_no, email_id, emailId, country_code = '+91', location_link, address, city, state,
        price, vehicle_make, vehicle_model, battery_level, jump_start_required, payment_status, mode_of_payment,
        transaction_id, booking_status, lead_status = null, driver_name = null, booking_completed_by = null,
        driver_id = null, rsa_id = null,
        booking_date = null, booking_completed_date = null, cancellation_remarks = null, is_booking_completed,
        reason_for_non_conversion = null, lead_remarks = null, podId = null,
        van_id = null, vanId = null, pod_id = null,
    } = mergeParam(req);

    const proofOfTransaction = req.files?.['proof_of_transaction']?.[0]?.filename || null;
    const serviceTermsCondition = req.files?.['service_terms_condition']?.[0]?.filename || null;
    const email = toNullableText(email_id || emailId);
    const mobileNo = toNullableText(mobile_no);

    if (!request_id) {
        return resp.json({ status: 0, code: 422, message: ['request_id is required.'] });
    }
    const existing = await queryDB(`
        SELECT 
            request_id, rider_id, mobile_no, email_id, is_booking_completed, order_status,
            proof_of_transaction, service_terms_condition, van_id, van_data,
            reason_for_non_conversion, lead_remarks
        FROM ${RSA_OFFLINE_BOOKING_TABLE}
        WHERE request_id = ?
        LIMIT 1`, [request_id]
    );
    if (!existing) {
        return resp.json({ status: 0, code: 404, message: ['Offline booking not found.'] });
    }
    // Not sent by older clients — keep the stored value. No -> Yes is allowed; Yes -> No is not (rider already created).
    const existingBookingCompleted = existing.is_booking_completed || 'Yes';
    const bookingCompleted = parseBookingCompletedFlag(is_booking_completed) || existingBookingCompleted;
    if (existingBookingCompleted === 'Yes' && bookingCompleted === 'No') {
        return resp.json({ status: 0, code: 422, message: ['A completed booking cannot be changed to not completed.'] });
    }
    const isBookingNotCompleted = bookingCompleted === 'No';

    // Booking not completed: no field is mandatory, but at least mobile or email is needed to identify the customer later.
    if (isBookingNotCompleted) {
        if (!mobileNo && !email) {
            return resp.json({ status: 0, code: 422, message: ['mobile_no or email_id is required.'] });
        }
        // if (email) {
        //     const { isValid: emailValid, errors: emailErrors } = validateFields(
        //         { email_id: email },
        //         { email_id: ['email'] }
        //     );
        //     if (!emailValid) {
        //         return resp.json({ status: 0, code: 422, message: emailErrors });
        //     }
        // }
    }
    else {
        const { isValid, errors } = validateFields({
            ...mergeParam(req),
            mobile_no: mobileNo,
            email_id: email,
        }, {
            customer_name: ["required"],
            mobile_no: ["required"],
            email_id: ["required"],
            city: ["required"],
            state: ["required"],
            location_link: ["required"],
            address: ["required"],
            price: ["required"],
            booking_status: ["required"],
            vehicle_make: ["required"],
            vehicle_model: ["required"],
        });
        if (!isValid) {
            return resp.json({ status: 0, code: 422, message: errors });
        }
    }

    const statusInput = toNullableText(booking_status || lead_status) || (isBookingNotCompleted ? 'NC' : '');
    const orderStatus = mapOfflineBookingStatus(statusInput);
    if (!orderStatus) {
        return resp.json({
            status: 0,
            code: 422,
            message: [RSA_OFFLINE_STATUS_ALLOWED_MSG],
        });
    }
    if (!isBookingNotCompleted && orderStatus === 'NC') {
        return resp.json({
            status: 0,
            code: 422,
            message: ['Not Converted (NC) is only allowed when booking is not completed. Use Confirmed (CNF), Completed (PU), or Cancelled (C).'],
        });
    }

    // const wasCompleted = existing.order_status === 'PU';
    // PU applies completion fields; C requires cancellation remarks unless the booking is not completed.
    const isCompleted = orderStatus === 'PU';
    const isCancelled = orderStatus === 'C';
    const cancellationRemarks = isCancelled ? toNullableText(cancellation_remarks) : null;
    if (isCancelled && !cancellationRemarks && !isBookingNotCompleted) {
        return resp.json({ status: 0, code: 422, message: ['cancellation_remarks is required when booking status is Cancelled.'] });
    }
    const reasonForLeadDetails = String(reason_for_non_conversion ?? '').trim()
        ? reason_for_non_conversion
        : existing.reason_for_non_conversion;
    const leadRemarksForSave = lead_remarks !== undefined && lead_remarks !== null
        ? lead_remarks
        : existing.lead_remarks;
    const {
        error: leadDetailsError,
        reason_for_non_conversion: savedNonConversionReason,
        lead_remarks: savedLeadRemarks,
    } = resolveOfflineLeadDetails({
        orderStatus,
        isBookingNotCompleted,
        reason_for_non_conversion: reasonForLeadDetails,
        lead_remarks: leadRemarksForSave,
        existingReason: existing.reason_for_non_conversion,
        existingLeadRemarks: existing.lead_remarks,
    });
    if (leadDetailsError) {
        return resp.json({ status: 0, code: 422, message: [leadDetailsError] });
    }
    // Payment Information: required when is_booking_completed=Yes, or status is / becomes Completed (PU).
    if ((!isBookingNotCompleted || isCompleted) && !serviceTermsCondition && !existing.service_terms_condition) {
        return resp.json({ status: 0, code: 422, message: ['Service Terms & Condition is required.'] });
    }
    const cancelledBy = isCancelled ? 'Admin' : null;
    const { error: dateError, bookingDate, completedDate } = resolveOfflineDates(
        booking_date, booking_completed_date, isCompleted
    );
    if (dateError) {
        return resp.json({ status: 0, code: 422, message: [dateError] });
    }

    const selectedDriverId = resolveOfflineDriverIdFromRequest({ driver_id, rsa_id });
    if (isCompleted && !selectedDriverId) {
        return resp.json({
            status: 0,
            code: 422,
            message: ['rsa_id (driver) is required when booking status is Completed (PU).'],
        });
    }

    const resolvedVanId = resolveOfflineVanIdFromRequest({ podId, pod_id, van_id, vanId })
        || resolveOfflineVanId(existing?.van_id);
    if (isCompleted && !resolvedVanId) {
        return resp.json({
            status: 0,
            code: 422,
            message: ['Van ID (podId) is required when booking status is Completed (PU).'],
        });
    }
    const savedVanId = isBookingNotCompleted ? null : resolvedVanId;

    const bookingPrice = toNullableText(price) === null ? 0 : Number(price);
    const batteryLevel = toNullableText(battery_level) === null ? 0 : battery_level;
    const jumpStart = toYesNo(jump_start_required);
    const vehicleData = buildVehicleData(vehicle_make, vehicle_model);
    const savedProof = proofOfTransaction || existing.proof_of_transaction || null;
    const savedServiceTerms = serviceTermsCondition || existing.service_terms_condition || null;
    const modeOfPayment = isCancelled ? null : (mode_of_payment || null);

    let connection;
    try {
        connection = await startTransaction();

        // driver_id / rsa_id / booking_completed_by optional for Cancelled, Confirmed, and Not Converted.
        const driverInfo = await resolveOfflineRsaDriver(selectedDriverId, driver_name, booking_completed_by, connection);
        if (driverInfo === null) {
            await rollbackTransaction(connection);
            connection = null;
            return resp.json({ status: 0, code: 422, message: ['Invalid RSA driver selected.'] });
        }

        let savedVanData = null;
        if (!isBookingNotCompleted) {
            savedVanData = await buildOfflineVanDataJson(savedVanId, connection);
            if (isCompleted && savedVanId && !savedVanData) {
                await rollbackTransaction(connection);
                connection = null;
                return resp.json({ status: 0, code: 422, message: ['Invalid van selected.'] });
            }
        }
        let rider_id = null;
        let isNewRider = false;
        let savedCustomerName = toNullableText(customer_name);
        let savedCity = toNullableText(city);
        let savedState = toNullableText(state);
        let savedMobileNo = mobileNo;
        let savedEmail = email;
        let savedCountryCode = country_code || '+91';

        if (isBookingNotCompleted) {
            // Keep the rider on the same contact; otherwise look up again and fill empty name and city, state.
            const sameContact = existing.mobile_no === mobileNo && (existing.email_id || null) === email;
            let existingRider = null;
            if (sameContact && existing.rider_id) {
                existingRider = await queryDB(
                    `SELECT ${RIDER_LOOKUP_COLUMNS} FROM riders WHERE rider_id = ? LIMIT 1`,
                    [existing.rider_id],
                    connection
                );
            }
            if (!existingRider) {
                existingRider = await findRiderDetailsByMobileOrEmail(mobileNo, email, connection);
            }
            const filled = applyRiderDefaultsForIncompleteBooking({
                customer_name: savedCustomerName,
                city: savedCity,
                state: savedState,
                mobile_no: savedMobileNo,
                email_id: savedEmail,
                country_code: savedCountryCode,
            }, existingRider);
            rider_id = filled.rider_id || (sameContact ? existing.rider_id : null);
            savedCustomerName = filled.customer_name;
            savedCity = filled.city;
            savedState = filled.state;
            savedMobileNo = filled.mobile_no;
            savedEmail = filled.email_id;
            savedCountryCode = filled.country_code;
        } else {
            const riderResult = await findOrCreateRiderByMobile({
                mobile: mobileNo,
                country_code: country_code || '+91',
                customer_name,
                email,
                city,
                state,
            }, connection);
            if (riderResult.emailConflict) {
                await rollbackTransaction(connection);
                connection = null;
                return resp.json({ status: 0, code: 422, message: [RIDER_EMAIL_CONFLICT_MSG] });
            }
            ({ rider_id, isNewRider } = riderResult);

            if (isNewRider) {
                await linkUnassignedOfflineBookings(rider_id, mobileNo, email, connection);
            }
        }

        const update = await updateOfflineBookingRow({
            rider_id,
            is_booking_completed: bookingCompleted,
            customer_name: savedCustomerName,
            mobile_no: savedMobileNo,
            email_id: savedEmail,
            country_code: savedCountryCode,
            location_link: location_link || null,
            address: toNullableText(address),
            city: savedCity,
            state: savedState,
            price: bookingPrice,
            jump_start_required: jumpStart,
            battery_level: batteryLevel,
            vehicle_data: vehicleData,
            booking_price: bookingPrice,
            order_status: orderStatus,
            payment_status: payment_status || 'Pending',
            mode_of_payment: modeOfPayment,
            rsa_id: driverInfo.rsa_id,
            transaction_id: transaction_id || null,
            proof_of_transaction: savedProof,
            service_terms_condition: savedServiceTerms,
            booking_date: bookingDate,
            booking_completed_date: completedDate,
            cancellation_remarks: cancellationRemarks,
            cancelled_by: cancelledBy,
            reason_for_non_conversion: savedNonConversionReason,
            lead_remarks: savedLeadRemarks,
            van_id: savedVanId,
            van_data: savedVanData,
        }, request_id, connection);

        if (update.affectedRows === 0) {
            await rollbackTransaction(connection);
            connection = null;
            return resp.json({ status: 0, code: 500, message: ['Failed to update offline booking. Please try again.'] });
        }
        addTaskQ(async () => {

            let invoice_id = null;
            const existingInvoice = await queryDB(`
                SELECT invoice_id 
                FROM ${RSA_OFFLINE_INVOICE_TABLE} 
                WHERE request_id = ? LIMIT 1`, [request_id], connection
            );
            if (isCompleted) {
                if (existingInvoice?.invoice_id) {
                    invoice_id = existingInvoice.invoice_id;
                    await updateRecord(RSA_OFFLINE_INVOICE_TABLE, {
                        rider_id,
                        amount: bookingPrice,
                        payment_status: payment_status || 'Pending',
                        transaction_id: transaction_id || null,
                        invoice_date: moment().format('YYYY-MM-DD HH:mm:ss'),
                    }, ['request_id'], [request_id], connection);
                } else {
                    const temporaryInvoiceId = `TMP-${generateUniqueId({ length: 12 })}`;
                    const invoiceInsert = await insertRecord(RSA_OFFLINE_INVOICE_TABLE, [
                        'invoice_id', 'request_id', 'rider_id', 'amount', 'transaction_id', 'payment_status', 'invoice_date',
                    ], [
                        temporaryInvoiceId, request_id, rider_id, bookingPrice, transaction_id || null,
                        payment_status || 'Pending', moment().format('YYYY-MM-DD HH:mm:ss'),
                    ], connection);

                    if (invoiceInsert.affectedRows === 0) {
                        throw new Error('Failed to create offline RSA invoice');
                    }

                    invoice_id = buildOfflineInvoiceId(invoiceInsert.insertId);
                    await updateRecord(RSA_OFFLINE_INVOICE_TABLE, { invoice_id }, ['id'], [invoiceInsert.insertId], connection);
                }
            } else {
                invoice_id = existingInvoice?.invoice_id || null;
                if (existingInvoice?.invoice_id) {
                    await updateRecord(RSA_OFFLINE_INVOICE_TABLE, { rider_id }, ['request_id'], [request_id], connection);
                }
            }
            const statusChanged = existing.order_status !== orderStatus;
            const latestHistory = await queryDB(
                `SELECT id, driver_name, rsa_id FROM ${RSA_OFFLINE_HISTORY_TABLE}
                WHERE order_id = ?
                ORDER BY id DESC
                LIMIT 1`,
                [request_id], connection
            );

            if (!latestHistory || statusChanged) {
                await insertRecord(RSA_OFFLINE_HISTORY_TABLE, [
                    'order_id', 'rider_id', 'driver_name', 'rsa_id', 'order_status', 'remarks',
                ], [
                    request_id, rider_id, driverInfo.driver_name, driverInfo.rsa_id, orderStatus, cancellationRemarks,
                ], connection);
            } else {
                const historyUpdate = { rider_id };
                if ((driverInfo.driver_name || null) !== (latestHistory.driver_name || null)) {
                    historyUpdate.driver_name = driverInfo.driver_name;
                }
                if ((driverInfo.rsa_id || null) !== (latestHistory.rsa_id || null)) {
                    historyUpdate.rsa_id = driverInfo.rsa_id;
                }
                if (isCancelled) {
                    historyUpdate.remarks = cancellationRemarks;
                }
                await updateRecord(RSA_OFFLINE_HISTORY_TABLE,
                    historyUpdate, ['id'], [latestHistory.id], connection
                );
            }
            // Earlier history rows of a "not completed" booking may have been saved without a rider.
            if (rider_id) {
                await connection.execute(
                    `UPDATE ${RSA_OFFLINE_HISTORY_TABLE} SET rider_id = ? WHERE order_id = ? AND rider_id IS NULL`,
                    [rider_id, request_id]
                );
            }
            await commitTransaction(connection);
            connection = null;

            // // WhatsApp only for newly created riders when booking is Completed (PU).
            // const { whatsapp_status, whatsapp_campaign_id } = await sendOfflineBookingWhatsApp({
            //     isCompleted, isNewRider, request_id, customer_name, country_code, mobile_no : mobileNo,
            //     rider_id, logPrefix: 'editOfflineRSABooking',
            // });
        });
        return resp.json({
            status: 1,
            code: 200,
            message: ['Offline booking updated successfully!'],
        });
    } catch (error) {
        if (connection) {
            await rollbackTransaction(connection);
        }
        console.error('[editOfflineRSABooking] error:', error);
        return resp.json({ status: 0, code: 500, message: ['Failed to update offline RSA booking.'] });
    }
});

// Roadside assistance invoices.

export const invoiceData = async (req, resp) => {
    const { invoice_id } = req.body;
    const { isValid, errors } = validateFields(req.body, { invoice_id: ["required"] });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    // Offline invoices are numbered RAINV-## and live in their own table.
    const isOffline = /^INVPCO-/i.test(invoice_id);

    let data;
    if (isOffline) {
        data = await queryDB(`
            SELECT
                pci.invoice_id, pci.invoice_date, 'aed' AS currency,
                rs.customer_name AS name, rs.request_id, rs.battery_level AS current_percent,
                rs.price AS booking_amount, rs.booking_price
            FROM ${RSA_OFFLINE_INVOICE_TABLE} AS pci
            LEFT JOIN ${RSA_OFFLINE_BOOKING_TABLE} AS rs ON rs.request_id = pci.request_id
            WHERE pci.invoice_id = ?
        `, [invoice_id]);

        if (!data) return resp.json({ status: 0, code: 404, message: ["Invoice not found!"] });

        data.booking_source = 'Offline';
        data.servicePrice = Number(data.booking_amount ?? data.booking_price ?? 0);
        data.dis_price = 0;
        data.t_vat_amt = 0;
        data.price = Number(data.booking_price ?? data.booking_amount ?? 0);
        data.price_details = {};
    } else {
        data = await queryDB(`
            SELECT
                invoice_id, invoice_date, currency,
                rs.name, rs.request_id, rs.current_percent, price_details
            FROM road_assistance_invoice AS pci
            LEFT JOIN road_assistance AS rs ON rs.request_id = pci.request_id
            WHERE pci.invoice_id = ?
        `, [invoice_id]);

        if (!data) return resp.json({ status: 0, code: 404, message: ["Invoice not found!"] });

        const priceDetails = parsePriceDetails(data.price_details);

        data.currency = data.currency == "null" || data.currency == null ? 'aed' : data.currency;
        data.booking_source = 'Online';
        data.servicePrice = priceDetails.amount ?? 0;
        data.dis_price = priceDetails.discount_amt ?? 0;
        data.t_vat_amt = priceDetails.vat_amount ?? 0;
        data.price = priceDetails.total_price ?? 0;
        data.price_details = {};
    }
    return resp.json({
        message: ["Home Charging Invoice Details fetched successfully!"],
        data: data,
        status: 1,
        code: 200,
    });
};

export const evRoadAssistanceAssignVan = asyncHandler(async (req, resp) => {
    const params = mergeParam(req);
    const { booking_id } = params;
    const { isValid, errors } = validateFields(params, { booking_id: ['required'] });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    const resolvedVanId = resolveOfflineVanIdFromRequest(params);
    if (!resolvedVanId) {
        return resp.json({
            status: 0,
            code: 422,
            message: ['Van (pod_id / van_id) is required.'],
        });
    }
    const vanRow = await queryDB(`SELECT pod_id FROM pod_devices WHERE pod_id = ? AND status = 1 LIMIT 1`, [resolvedVanId]);
    if (!vanRow) {
        return resp.json({ status: 0, code: 422, message: ['Invalid or inactive van selected.'] });
    }

    const booking = await queryDB(
        `SELECT request_id, order_status, rsa_id FROM road_assistance WHERE request_id = ? LIMIT 1`,
        [booking_id]
    );
    if (!booking) {
        return resp.json({
            status: 0,
            code: 404,
            message: [`Sorry no booking found with this booking id ${booking_id}`],
        });
    }
    if (booking.order_status === 'C') {
        return resp.json({ status: 0, code: 422, message: ['Cannot assign van to a cancelled booking.'] });
    }
    if (booking.order_status === 'RO') {
        return resp.json({ status: 0, code: 422, message: ['Cannot assign van to a completed booking.'] });
    }

    const assignedRsaId = String(booking.rsa_id ?? '').trim();
    if (!assignedRsaId) {
        return resp.json({
            status: 0,
            code: 422,
            message: ['Assign a driver to this booking before assigning a van.'],
        });
    }

    const driverAssign = await queryDB(
        `SELECT 1 AS ok FROM order_assign WHERE order_id = ? AND rsa_id = ? LIMIT 1`,
        [booking_id, assignedRsaId]
    );
    if (!driverAssign) {
        return resp.json({
            status: 0,
            code: 422,
            message: ['No driver assignment found for this booking. Assign a driver first.'],
        });
    }

    const savedVanData = await buildOfflineVanDataJson(resolvedVanId);
    await updateRoadAssistanceBookingRow(
        { van_id: resolvedVanId, van_data: savedVanData },
        booking_id
    );

    return resp.json({
        status: 1,
        code: 200,
        message: ['Van assigned successfully!'],
        data: { booking_id, van_id: resolvedVanId, rsa_id: assignedRsaId },
    });
});


export const offlineMasterList = async (req, resp) => {
    try {
        const { package_data = 0 } = req.body;
        const [vanLists] = await db.execute(`
            SELECT pod_id as value, pod_name as label FROM pod_devices WHERE status = 1`
        );
        const [rsaList] = await db.execute(`SELECT rsa_id, rsa_name FROM rsa WHERE booking_type = ? `, ['Portable Charger']);

        const [vehicles] = await db.execute(`
            SELECT DISTINCT TRIM(make) AS make, TRIM(model) AS model
            FROM vehicle_brand_list
            WHERE status = ?
            AND make IS NOT NULL AND TRIM(make) != '' AND model IS NOT NULL AND TRIM(model) != ''
            ORDER BY make ASC, model ASC `, [1]
        );
        let package_lists = [];
        if (package_data) {
            const [packageLists] = await db.execute(`
                SELECT package_id as value, package_name as label 
                FROM portable_charger_charging_packages 
                WHERE status = 1 AND is_deleted = 0 AND order_id IS NULL
                ORDER BY charging_capacity ASC `
            );
            package_lists = packageLists;
        }
        return resp.json({
            status: 1,
            code: 200,
            message: ["All master List fetch successfully!"],
            vanList: vanLists,
            vehicleList: buildVehicleBrandResponse(vehicles),
            rsaList: rsaList,
            packageLists: package_lists
        });
    } catch (error) {
        console.error('Error fetching device list:', error);
        return resp.json({ message: 'Error fetching device lists' });
    }
};
const buildVehicleBrandResponse = (vehicles) => {
    const vehicleMap = new Map();
    vehicles.forEach(({ make, model }) => {
        if (!vehicleMap.has(make)) {
            vehicleMap.set(make, {
                value: make,
                label: make,
                models: [],
            });
        }
        vehicleMap.get(make).models.push({
            value: model,
            label: model,
        });
    });
    return Array.from(vehicleMap.values());
};
