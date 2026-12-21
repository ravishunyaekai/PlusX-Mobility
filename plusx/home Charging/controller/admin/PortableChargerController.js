import db from '../../../../config/indiadb.js';
import dotenv from 'dotenv';
import moment from 'moment';
import { mergeParam, asyncHandler, convertTo24HourFormat, formatDateInQuery, createNotification, pushNotification, deleteFile, formatDateTimeInQuery } from '../../../../utils.js';
import { queryDB, getPaginatedData, insertRecord, updateRecord } from '../../../../dbUtils.js';
import validateFields from "../../../../validation.js";
import generateUniqueId from 'generate-unique-id';
import emailQueue from '../../../../emailQueue.js';
import { tryCatchErrorHandler } from '../../../../middleware/errorHandler.js';
dotenv.config();

const OFFLINE_DEVICE_NAME = 'Admin Offline';
// const OFFLINE_ADDED_FROM  = 'POD Offline';
const OFFLINE_BOOKING_TABLE = 'portable_charger_offline_booking';
// const OFFLINE_HISTORY_TABLE = 'portable_charger_offline_order_history';
const OFFLINE_INVOICE_TABLE = 'portable_charger_offline_invoice';

export const chargerList = async (req, resp) => {
    try {
        const { rider_id, page_no, search_text = '' } = req.body;
        const { isValid, errors } = validateFields(req.body, { page_no: ["required"] });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const result = await getPaginatedData({
            tableName: 'portable_charger',
            columns: 'charger_id, charger_name, charger_price, charger_feature, image, charger_type, status',
            sortColumn: 'created_at',
            sortOrder: 'DESC',
            page_no,
            limit: 10,
            liveSearchFields: ['charger_id', 'charger_name'],
            liveSearchTexts: [search_text, search_text],
            whereField: 'status',
            whereValue: 1
        });

        const [slotData] = await db.execute(`SELECT slot_id, start_time, end_time, booking_limit FROM portable_charger_slot WHERE status = ?`, [1]);

        return resp.json({
            status: 1,
            code: 200,
            message: ["Mobile EV Charging List fetch successfully!"],
            data: result.data,
            slot_data: slotData,
            total_page: result.totalPage,
            total: result.total,
        });
    } catch (error) {
        console.error('Error fetching charger list:', error);
        resp.json({ message: 'Error fetching charger lists' });
    }
};

export const chargerDetails = async (req, resp) => {
    try {
        const { charger_id, } = req.body;

        const { isValid, errors } = validateFields(req.body, {
            charger_id: ["required"]
        });

        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const [chargerDetails] = await db.execute(`
            SELECT 
                charger_id, charger_name, charger_price, charger_feature, image, charger_type, status
            FROM 
                portable_charger 
            WHERE 
                charger_id = ?`,
            [charger_id]
        );

        return resp.json({
            status: 1,
            code: 200,
            message: ["Mobile EV Charging Details fetched successfully!"],
            data: chargerDetails[0],
            base_url: `${process.env.DIR_UPLOADS}charger-images/`

        });
    } catch (error) {
        console.error('Error fetching charger details:', error);
        return resp.json({ status: 0, message: 'Error fetching charger details' });
    }
};

export const addCharger = async (req, resp) => {
    try {
        const { charger_name, charger_price, charger_feature, charger_type, status = 1 } = req.body;
        const charger_image = req.files && req.files['charger_image'] ? req.files['charger_image'][0].filename : null;

        const { isValid, errors } = validateFields({
            charger_name, charger_price, charger_feature, charger_image, charger_type
        }, {
            charger_name: ["required"],
            charger_price: ["required"],
            charger_feature: ["required"],
            charger_image: ["required"],
            charger_type: ["required"]
        });

        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const last = await queryDB(`SELECT id FROM portable_charger ORDER BY id DESC LIMIT 1`);
        const start = last ? last.id : 0;
        const nextId = start + 1;
        const chargerId = 'PCGR' + String(nextId).padStart(4, '0');

        const insert = await insertRecord('portable_charger', [
            'charger_id', 'charger_name', 'charger_price', 'charger_feature', 'image', 'charger_type', 'status'
        ], [
            chargerId, charger_name, charger_price, charger_feature, charger_image, charger_type, status
        ]);

        return resp.json({
            code: 200,
            message: insert.affectedRows > 0 ? ['Charger added successfully!'] : ['Oops! Something went wrong. Please try again.'],
            status: insert.affectedRows > 0 ? 1 : 0
        });
    } catch (error) {
        console.error('Something went wrong:', error);
        resp.json({ message: 'Something went wrong' });
    }
};

export const editCharger = async (req, resp) => {
    try {
        const { charger_id, charger_name, charger_price, charger_feature, charger_type, status } = req.body;
        const { isValid, errors } = validateFields(req.body, {
            charger_id: ["required"],
            charger_name: ["required"],
            charger_price: ["required"],
            charger_feature: ["required"],
            charger_type: ["required"],
            status: ["required"]
        });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const charger = await queryDB(`SELECT image FROM portable_charger WHERE charger_id = ?`, [charger_id]);
        if (!charger) return resp.json({ status: 0, message: "Charger Data can not edit, or invalid charger Id" });

        const charger_image = req.files['charger_image'] ? req.files['charger_image'][0].filename : charger.image;

        const updates = { charger_name, charger_price, charger_feature, charger_type, status, image: charger_image };
        const update = await updateRecord('portable_charger', updates, ['charger_id'], [charger_id]);

        deleteFile('charger-images', charger.image);

        return resp.json({
            status: update.affectedRows > 0 ? 1 : 0,
            code: 200,
            message: update.affectedRows > 0 ? ['Charger updated successfully!'] : ['Failed to update. Please try again.'],
        });

    } catch (error) {
        console.log('Something went wrong:', error);
        return resp.json({ message: 'Something went wrong' });
    }
};

export const deleteCharger = async (req, resp) => {
    try {
        const { charger_id } = req.body;
        const { isValid, errors } = validateFields(req.body, { charger_id: ["required"] });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const charger = await queryDB(`SELECT image FROM portable_charger WHERE charger_id = ?`, [charger_id]);
        if (!charger) return resp.json({ status: 0, message: "Charger Data can not be deleted, or invalid" });

        const [del] = await db.execute(`DELETE FROM portable_charger WHERE charger_id = ?`, [charger_id]);
        deleteFile('charger-images', charger.image);

        return resp.json({
            code: 200,
            message: del.affectedRows > 0 ? ['Charger deleted successfully!'] : ['Oops! Something went wrong. Please try again.'],
            status: del.affectedRows > 0 ? 1 : 0
        });
    } catch (err) {
        console.error('Error deleting mobile EV charging', err);
        return resp.json({ status: 0, message: 'Error deleting mobile EV charging' });
    }
};

export const chargerBookingListOld = async (req, resp) => {
    try {
        const { page_no, booking_id, name, contact, status, start_date, end_date, search_text = '', scheduleFilters, areaSelected, rowSelected } = req.body;
        const { isValid, errors } = validateFields(req.body, { page_no: ["required"] });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const params = {
            tableName: 'portable_charger_booking',
            columns: `city,booking_id, rider_id, user_name, status, address_alert, rescheduled_booking, 
            (select rsa_name from rsa where rsa.rsa_id = portable_charger_booking.rsa_id) as rsa_name, 
                ${formatDateInQuery(['slot_date'])}, concat(slot_date, " ", slot_time) as slot_time, ${formatDateTimeInQuery(['created_at'])}, area`,
            sortColumn: 'created_at DESC,slot_date DESC, slot_time ASC',
            sortOrder: '',
            page_no,
            limit: rowSelected || 10,
            liveSearchFields: ['booking_id', 'user_name'],
            liveSearchTexts: [search_text, search_text],
            whereField: ['status'],
            whereValue: ['PNR'],
            whereOperator: ["!="],
            // whereValue       : ['exp'],
            // whereOperator    : ["!="]
        };

        if (start_date && end_date) {

            const startToday = new Date(start_date);
            const startFormattedDate = `${startToday.getFullYear()}-${(startToday.getMonth() + 1).toString()
                .padStart(2, '0')}-${startToday.getDate().toString().padStart(2, '0')}`;

            const givenStartDateTime = startFormattedDate + ' 00:00:01';
            const modifiedStartDateTime = moment(givenStartDateTime).subtract(4, 'hours');
            const start = modifiedStartDateTime.format('YYYY-MM-DD HH:mm:ss')

            const endToday = new Date(end_date);
            const formattedEndDate = `${endToday.getFullYear()}-${(endToday.getMonth() + 1).toString()
                .padStart(2, '0')}-${endToday.getDate().toString().padStart(2, '0')}`;
            const end = formattedEndDate + ' 19:59:59';

            params.whereField.push('created_at', 'created_at');
            params.whereValue.push(start, end);
            params.whereOperator.push('>=', '<=');
        }
        if (scheduleFilters.start_date && scheduleFilters.end_date) {

            const schStart = moment(scheduleFilters.start_date).format("YYYY-MM-DD");
            const schEnd = moment(scheduleFilters.end_date, "YYYY-MM-DD").format("YYYY-MM-DD");

            params.whereField.push('slot_date', 'slot_date');
            params.whereValue.push(schStart, schEnd);
            params.whereOperator.push('>=', '<=');
        }
        if (status) {
            params.whereField.push('status');
            params.whereValue.push(status);
            params.whereOperator.push('=');
        }
        if (areaSelected) {
            params.whereField.push('area');
            params.whereValue.push(areaSelected);
            params.whereOperator.push('=');
        }
        const result = await getPaginatedData(params);
        return resp.json({
            status: 1,
            code: 200,
            message: ["Mobile EV Charging Booking List fetched successfully!"],
            data: result.data,
            total_page: result.totalPage,
            total: result.total,
        });
    } catch (error) {
        console.error('Error fetching charger booking list:', error);
        return resp.json({ status: 0, message: 'Error fetching charger booking lists' });
    }
};


export const chargerBookingList = async (req, resp) => {
    try {
        const {
            page_no,
            booking_id,
            name,
            contact,
            status,
            start_date,
            end_date,
            search_text = '',
            scheduleFilters = {},
            areaSelected,
            rowSelected
        } = req.body;

        const { isValid, errors } = validateFields(req.body, {
            page_no: ["required"]
        });

        if (!isValid) {
            return resp.json({
                status: 0,
                code: 422,
                message: errors
            });
        }

        // =========================================
        // ONLINE + OFFLINE BOOKINGS
        // Both SELECT statements MUST have the
        // exact same column order.
        // =========================================

        const combinedBookings = `(
            SELECT
                booking_id COLLATE utf8mb4_unicode_ci AS booking_id,

                rider_id COLLATE utf8mb4_unicode_ci AS rider_id,

                user_name COLLATE utf8mb4_unicode_ci AS user_name,

                status COLLATE utf8mb4_unicode_ci AS status,

                address_alert COLLATE utf8mb4_unicode_ci AS address_alert,

                CAST(rescheduled_booking AS CHAR)
                    COLLATE utf8mb4_unicode_ci AS rescheduled_booking,

                (
                    SELECT rsa_name
                    FROM rsa
                    WHERE rsa.rsa_id COLLATE utf8mb4_unicode_ci =
                          portable_charger_booking.rsa_id COLLATE utf8mb4_unicode_ci
                    LIMIT 1
                ) COLLATE utf8mb4_unicode_ci AS rsa_name,

                ${formatDateInQuery(['slot_date'])},

                CONCAT(slot_date, ' ', slot_time)
                    COLLATE utf8mb4_unicode_ci AS slot_time,

                ${formatDateTimeInQuery(['created_at'])},

                area COLLATE utf8mb4_unicode_ci AS area,

                JSON_UNQUOTE(
                    JSON_EXTRACT(package_data, '$.package_id')
                ) COLLATE utf8mb4_unicode_ci AS package_id,

                vehicle_data COLLATE utf8mb4_unicode_ci AS vehicle_data,

                pod_id COLLATE utf8mb4_unicode_ci AS pod_id

            FROM portable_charger_booking

            WHERE
                status != 'PNR'
                AND COALESCE(device_name, '') != '${OFFLINE_DEVICE_NAME}'

            UNION ALL

            SELECT
                b.request_id COLLATE utf8mb4_unicode_ci AS booking_id,

                b.rider_id COLLATE utf8mb4_unicode_ci AS rider_id,

                b.customer_name COLLATE utf8mb4_unicode_ci AS user_name,

                b.order_status COLLATE utf8mb4_unicode_ci AS status,

                NULL AS address_alert,

                NULL AS rescheduled_booking,

                (
                    SELECT r.rsa_name
                    FROM rsa AS r
                    WHERE r.rsa_id COLLATE utf8mb4_unicode_ci =
                          b.rsa_id COLLATE utf8mb4_unicode_ci
                    LIMIT 1
                ) COLLATE utf8mb4_unicode_ci AS rsa_name,

                DATE_FORMAT(
                    CONVERT_TZ(b.created_at, 'UTC', 'Asia/Kolkata'),
                    '%Y-%m-%d'
                ) AS slot_date,

                DATE_FORMAT(
                    CONVERT_TZ(b.created_at, 'UTC', 'Asia/Kolkata'),
                    '%Y-%m-%d %H:%i:%s'
                ) AS slot_time,

                ${formatDateTimeInQuery(['b.created_at'])},

                b.state COLLATE utf8mb4_unicode_ci AS area,

                JSON_UNQUOTE(
                    JSON_EXTRACT(b.package_data, '$.package_id')
                ) COLLATE utf8mb4_unicode_ci AS package_id,

                b.vehicle_data COLLATE utf8mb4_unicode_ci AS vehicle_data,

                b.van_id COLLATE utf8mb4_unicode_ci AS pod_id

            FROM ${OFFLINE_BOOKING_TABLE} AS b

            WHERE b.order_status = 'PU'
        ) AS bookings`;

        // =========================================
        // PAGINATION PARAMETERS
        // =========================================

        const params = {
            tableName: combinedBookings,

            columns: `
                booking_id,
                rider_id,
                user_name,
                status,
                address_alert,
                rescheduled_booking,
                rsa_name,
                slot_date,
                slot_time,
                created_at,
                area,
                package_id,
                vehicle_data,
                pod_id
            `,

            sortColumn: 'slot_date DESC, slot_time ASC',
            sortOrder: '',
            page_no,
            limit: rowSelected || 10,

            liveSearchFields: ['booking_id', 'user_name'],
            liveSearchTexts: [search_text, search_text],

            whereField: ['status'],
            whereValue: ['PNR'],
            whereOperator: ['!=']
        };

        // =========================================
        // CREATED DATE FILTER
        // =========================================

        if (start_date && end_date) {
            const start = moment(
                `${start_date} 00:00:01`,
                "YYYY-MM-DD HH:mm:ss"
            )
                .subtract(4, "hours")
                .format("YYYY-MM-DD HH:mm:ss");

            const end = moment(end_date, "YYYY-MM-DD")
                .format("YYYY-MM-DD") + " 19:59:59";

            params.whereField.push('created_at', 'created_at');
            params.whereValue.push(start, end);
            params.whereOperator.push('>=', '<=');
        }

        // =========================================
        // SCHEDULE DATE FILTER
        // =========================================

        if (scheduleFilters.start_date && scheduleFilters.end_date) {
            const schStart = moment(scheduleFilters.start_date)
                .format("YYYY-MM-DD");

            const schEnd = moment(scheduleFilters.end_date)
                .format("YYYY-MM-DD");

            params.whereField.push('slot_date', 'slot_date');
            params.whereValue.push(schStart, schEnd);
            params.whereOperator.push('>=', '<=');
        }

        // =========================================
        // BOOKING STATUS FILTER
        // =========================================

        if (status) {
            params.whereField.push('status');
            params.whereValue.push(status);
            params.whereOperator.push('=');
        }

        // =========================================
        // AREA FILTER
        // =========================================

        if (areaSelected) {
            params.whereField.push('area');
            params.whereValue.push(areaSelected);
            params.whereOperator.push('=');
        }

        // =========================================
        // FETCH PAGINATED DATA
        // =========================================

        const result = await getPaginatedData(params);

        return resp.json({
            status: 1,
            code: 200,
            message: [
                "Portable Charger Booking List fetched successfully!"
            ],
            data: result.data,
            total_page: result.totalPage,
            total: result.total
        });

    } catch (error) {
        console.error('Error fetching charger booking list:', error);

        return resp.json({
            status: 0,
            message: 'Error fetching charger booking lists'
        });
    }
};


export const chargerBookingDetails = asyncHandler(async (req, resp) => {
    try {
        const { booking_id } = req.body;

        if (!booking_id) {
            return resp.json({
                status: 0,
                code: 400,
                message: ['Booking ID is required.']
            });
        }

        // =====================================================
        // 1. CHECK ONLINE PORTABLE CHARGER BOOKING
        // =====================================================

        const [bookingRows] = await db.execute(`
            SELECT
                current_percent,
                booking_id,
                rider_id,
                ${formatDateTimeInQuery(['created_at'])},
                user_name,
                country_code,
                contact_no,
                status,
                address,
                latitude,
                area,
                longitude,
                service_name,
                service_price,
                service_type,
                service_feature,
                ${formatDateInQuery(['slot_date'])},
                slot_time,
                parking_number,
                parking_floor,

                (
                    SELECT CONCAT(
                        rsa_name,
                        ',',
                        country_code,
                        '-',
                        mobile
                    )
                    FROM rsa
                    WHERE
                        rsa.rsa_id COLLATE utf8mb4_unicode_ci =
                        portable_charger_booking.rsa_id COLLATE utf8mb4_unicode_ci
                    LIMIT 1
                ) AS rsa_data,

                vehicle_id,
                vehicle_data,
                package_data,

                (
                    SELECT pod_name
                    FROM pod_devices AS pd
                    WHERE
                        pd.pod_id COLLATE utf8mb4_unicode_ci =
                        portable_charger_booking.pod_id COLLATE utf8mb4_unicode_ci
                    LIMIT 1
                ) AS pod_name,

                (
                    SELECT COUNT(*)
                    FROM portable_charger_booking AS pcb
                    WHERE
                        pcb.rider_id = portable_charger_booking.rider_id
                        AND pcb.booking_id COLLATE utf8mb4_unicode_ci !=
                        portable_charger_booking.booking_id COLLATE utf8mb4_unicode_ci
                ) AS cust_booking_count

            FROM portable_charger_booking

            WHERE
                booking_id COLLATE utf8mb4_unicode_ci =
                CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci

            LIMIT 1
        `, [booking_id]);

        let bookingResult = bookingRows[0];

        // =====================================================
        // 2. IF ONLINE BOOKING NOT FOUND, CHECK OFFLINE BOOKING
        // =====================================================

        if (!bookingResult) {

            const [offlineRows] = await db.execute(`
                SELECT
                    b.*,

                    (
                        SELECT CONCAT(
                            rsa_name,
                            ',',
                            country_code,
                            '-',
                            mobile
                        )
                        FROM rsa
                        WHERE
                            rsa.rsa_id COLLATE utf8mb4_unicode_ci =
                            b.rsa_id COLLATE utf8mb4_unicode_ci
                        LIMIT 1
                    ) AS rsa_data,

                    (
                        SELECT rsa_name
                        FROM rsa
                        WHERE
                            rsa.rsa_id COLLATE utf8mb4_unicode_ci =
                            b.rsa_id COLLATE utf8mb4_unicode_ci
                        LIMIT 1
                    ) AS rsa_name

                FROM portable_charger_offline_booking AS b

                WHERE
                    b.request_id COLLATE utf8mb4_unicode_ci =
                    CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci

                LIMIT 1
            `, [booking_id]);

            const offlineBooking = offlineRows[0];

            // Booking not found in either table.
            if (!offlineBooking) {
                return resp.json({
                    status: 0,
                    code: 404,
                    message: ['Booking not found.']
                });
            }

            // Main booking details API should return only
            // completed offline bookings.
            if (offlineBooking.order_status !== 'PU') {
                return resp.json({
                    status: 0,
                    code: 404,
                    message: ['Booking not found.']
                });
            }

            // =================================================
            // 3. FETCH OFFLINE BOOKING HISTORY
            // =================================================

            const [offlineHistory] = await db.execute(`
                SELECT
                    order_status,
                    driver_name,
                    rsa_id,
                    remarks,
                    ${formatDateTimeInQuery(['created_at'])}

                FROM portable_charger_offline_order_history

                WHERE
                    order_id COLLATE utf8mb4_unicode_ci =
                    CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci

                ORDER BY id ASC
            `, [booking_id]);

            // =================================================
            // 4. NORMALIZE OFFLINE BOOKING DATA
            // =================================================

            bookingResult = {
                ...offlineBooking,

                booking_id: offlineBooking.request_id,
                booking_source: 'Offline',

                user_name: offlineBooking.customer_name,
                contact_no: offlineBooking.mobile_no,

                address: offlineBooking.address,
                area: offlineBooking.city,
                status: offlineBooking.order_status,

                vehicle_data: offlineBooking.vehicle_data || '',

                package_data: offlineBooking.package_data,

                rsa_data: offlineBooking.rsa_data,

                cust_booking_count: 0,

                imageUrl: `${process.env.DIR_UPLOADS}portable-charger/`
            };

            // Parse package_data if it is stored as JSON.
            try {
                let packageData = bookingResult.package_data;

                if (typeof packageData === 'string') {
                    packageData = JSON.parse(packageData);
                }

                bookingResult.package_data = {
                    charging_fee: packageData?.charging_fees || 0,
                    package_id: packageData?.package_id || '',
                    package_name: packageData?.package_name || '',
                    charging_capacity: parseFloat(
                        packageData?.charging_capacity ?? 0
                    ).toFixed(0),
                    price_per_unit: parseFloat(
                        packageData?.price_per_unit || 0
                    ).toFixed(0),
                    service_fee: packageData?.service_fee || 0
                };

            } catch (error) {
                bookingResult.package_data = {};
            }

            // =================================================
            // 5. FORMAT OFFLINE BOOKING HISTORY
            // =================================================

            const history = offlineHistory.map((item) => ({
                order_status: item.order_status,
                cancel_by: null,
                reason: item.remarks,
                rsa_id: item.rsa_id || offlineBooking.rsa_id,
                created_at: item.created_at,
                image: null,
                remarks: item.remarks,
                rsa_name: item.driver_name || offlineBooking.rsa_name
            }));

            return resp.json({
                status: 1,
                code: 200,
                message: [
                    'Booking details fetched successfully!'
                ],
                data: {
                    booking: bookingResult,
                    history,
                    feedBack: null
                }
            });
        }

        // =====================================================
        // 6. ONLINE BOOKING
        // =====================================================

        bookingResult.booking_source = 'Online';

        // =====================================================
        // 7. NORMALIZE PACKAGE DATA
        // =====================================================

        try {
            let packageData = bookingResult.package_data;

            if (typeof packageData === 'string') {
                packageData = JSON.parse(packageData);
            }

            bookingResult.package_data = {
                charging_fee: packageData?.charging_fees || 0,
                package_id: packageData?.package_id || '',
                package_name: packageData?.package_name || '',
                charging_capacity: parseFloat(
                    packageData?.charging_capacity ?? 0
                ).toFixed(0),
                price_per_unit: parseFloat(
                    packageData?.price_per_unit || 0
                ).toFixed(0),
                service_fee: packageData?.service_fee || 0
            };

        } catch (error) {
            bookingResult.package_data = {};
        }

        // =====================================================
        // 8. FETCH VEHICLE DETAILS IF VEHICLE DATA IS EMPTY
        // =====================================================

        if (
            bookingResult.vehicle_data === '' ||
            bookingResult.vehicle_data === null
        ) {
            const vehicledata = await queryDB(`
                SELECT
                    vehicle_make,
                    vehicle_model,
                    vehicle_specification,
                    emirates,
                    vehicle_code,
                    vehicle_number

                FROM riders_vehicles

                WHERE rider_id = ?
                    AND vehicle_id = ?

                LIMIT 1
            `, [
                bookingResult.rider_id,
                bookingResult.vehicle_id
            ]);

            if (vehicledata) {
                bookingResult.vehicle_data =
                    vehicledata.vehicle_make + ', ' +
                    vehicledata.vehicle_model + ', ' +
                    vehicledata.vehicle_specification + ', ' +
                    vehicledata.emirates + '-' +
                    vehicledata.vehicle_code + '-' +
                    vehicledata.vehicle_number;
            }
        }

        // =====================================================
        // 9. FETCH ONLINE BOOKING HISTORY
        // =====================================================

        const [bookingHistory] = await db.execute(`
            SELECT
                order_status,
                cancel_by,
                cancel_reason AS reason,
                rsa_id,
                ${formatDateTimeInQuery(['created_at'])},
                image,
                remarks,

                (
                    SELECT rsa.rsa_name
                    FROM rsa
                    WHERE
                        rsa.rsa_id COLLATE utf8mb4_unicode_ci =
                        portable_charger_history.rsa_id COLLATE utf8mb4_unicode_ci
                    LIMIT 1
                ) AS rsa_name

            FROM portable_charger_history

            WHERE
                booking_id COLLATE utf8mb4_unicode_ci =
                CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci

            ORDER BY id ASC
        `, [booking_id]);

        const history = bookingHistory;

        // =====================================================
        // 10. PRESERVE EXISTING CNF TO RSB LOGIC
        // =====================================================

        const order_status = history.filter(
            item => item.order_status === 'CNF'
        );

        if (order_status.length > 1) {

            const matchingIndexes = history
                .map((item, index) =>
                    item.order_status === 'CNF' ? index : -1
                )
                .filter(index => index !== -1);

            const lastValue =
                matchingIndexes[matchingIndexes.length - 1];

            history[lastValue].order_status = 'RSB';
        }

        // =====================================================
        // 11. IMAGE URL
        // =====================================================

        bookingResult.imageUrl =
            `${process.env.DIR_UPLOADS}portable-charger/`;

        // =====================================================
        // 12. FETCH FEEDBACK
        // =====================================================

        const feedBack = await queryDB(`
            SELECT
                rating,
                description,
                ${formatDateTimeInQuery(['created_at'])}

            FROM portable_charger_booking_feedback

            WHERE
                booking_id COLLATE utf8mb4_unicode_ci =
                CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci

            LIMIT 1
        `, [booking_id]);

        // =====================================================
        // 13. SUCCESS RESPONSE
        // =====================================================

        return resp.json({
            status: 1,
            code: 200,
            message: [
                'Booking details fetched successfully!'
            ],
            data: {
                booking: bookingResult,
                history,
                feedBack
            }
        });

    } catch (error) {
        console.error(
            'Error fetching booking details:',
            error
        );

        return resp.json({
            status: 0,
            code: 500,
            message: [
                'Error fetching booking details'
            ]
        });
    }
});


/* Invoice */
export const invoiceList = async (req, resp) => {
    try {
        const { page_no, start_date, end_date, search_text } = req.body;

        const { isValid, errors } = validateFields(req.body, {
            page_no: ["required"]
        });

        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const whereFields = []
        const whereValues = []
        const whereOperators = []

        if (start_date && end_date) {

            const startToday = new Date(start_date);
            const startFormattedDate = `${startToday.getFullYear()}-${(startToday.getMonth() + 1).toString()
                .padStart(2, '0')}-${startToday.getDate().toString().padStart(2, '0')}`;

            const givenStartDateTime = startFormattedDate + ' 00:00:01';
            const modifiedStartDateTime = moment(givenStartDateTime).subtract(4, 'hours');
            const start = modifiedStartDateTime.format('YYYY-MM-DD HH:mm:ss')

            const endToday = new Date(end_date);
            const formattedEndDate = `${endToday.getFullYear()}-${(endToday.getMonth() + 1).toString()
                .padStart(2, '0')}-${endToday.getDate().toString().padStart(2, '0')}`;
            const end = formattedEndDate + ' 19:59:59';

            whereFields.push('created_at', 'created_at');
            whereValues.push(start, end);
            whereOperators.push('>=', '<=');
        }
        const result = await getPaginatedData({
            tableName: 'portable_charger_invoice',
            columns: `
                invoice_id, 
                amount, 
                payment_status, 
                invoice_date, 
                currency, 
                (
                    select 
                        concat(user_name, ",", country_code, "-", contact_no) 
                    from portable_charger_booking as pcb 
                    where pcb.booking_id = portable_charger_invoice.request_id 
                    limit 1
                ) AS riderDetails`,
            sortColumn: 'invoice_date',
            sortOrder: 'DESC',
            page_no,
            limit: 10,
            liveSearchFields: ['invoice_id'],
            liveSearchTexts: [search_text],
            whereField: whereFields,
            whereValue: whereValues,
            whereOperator: whereOperators
        });
        return resp.json({
            status: 1,
            code: 200,
            message: ["Mobile EV Charging Invoice List fetched successfully!"],
            data: result.data,
            total_page: result.totalPage,
            total: result.total,
        });
    } catch (error) {
        console.error('Error fetching invoice list:', error);
        return resp.json({ status: 0, message: 'Error fetching invoice lists' });
    }
};
export const invoiceDetailsOld = async (req, resp) => {
    try {
        const { invoice_id } = req.body;
        const { isValid, errors } = validateFields(req.body, { invoice_id: ["required"] });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const data = await queryDB(`
        SELECT 
            invoice_id, 
            invoice_date, 
            currency,  
            pcb.user_name, 
            pcb.booking_id, 
            pcb.created_at, 
            pcb.start_charging_level, 
            pcb.end_charging_level,
            pcb.package_data,
            (SELECT coupan_percentage FROM coupon_usage WHERE booking_id = pci.request_id) AS discount,
            (SELECT portable_price FROM booking_price LIMIT 1) as booking_price
        FROM 
            portable_charger_invoice AS pci 
        LEFT JOIN 
            portable_charger_booking AS pcb ON pcb.booking_id = pci.request_id
        WHERE pci.invoice_id = ?
    `, [invoice_id]);

        const today = moment('2025-07-17').format("YYYY-MM-DD");
        const bookingdate = moment(data.created_at).format("YYYY-MM-DD");

        data.kw = 25;
        if (bookingdate > today) {
            let chargeLevel = data.end_charging_level - data.start_charging_level;
            const chargingPercent = Math.floor((chargeLevel) * 36) / 100;

            data.kw = chargeLevel + chargingPercent;
        }
        // data.kw           = 25;
        data.kw_dewa_amt = data.kw * 0.44;
        data.kw_cpo_amt = data.kw * 0.26;
        data.delv_charge = (parseFloat(data.booking_price) - (data.kw_dewa_amt + data.kw_cpo_amt));
        data.dis_price = 0;
        if (data.discount > 0) {
            if (data.discount != parseFloat(100)) {
                const dis_price = (parseFloat(data.booking_price) * data.discount);
                const total_amt = parseFloat(data.booking_price) - dis_price;

                data.dis_price = dis_price;
                data.t_vat_amt = Math.floor((total_amt) * 185);
                data.price = total_amt + data.t_vat_amt;

            } else {
                data.t_vat_amt = Math.floor((parseFloat(data.booking_price)) * 18);
                const total_amt = parseFloat(parseFloat(data.booking_price)) + parseFloat(data.t_vat_amt);

                const dis_price = (total_amt * data.discount);
                data.dis_price = dis_price;
                data.price = total_amt - dis_price;
            }
        } else {
            data.t_vat_amt = ((parseFloat(data.booking_price)) * 18);
            data.price = parseFloat(data.booking_price) + data.t_vat_amt;
        }
        return resp.json({
            message: ["Mobile EV Charging Invoice Details fetched successfully!"],
            data: data,
            status: 1,
            code: 200,
        });
    }
    catch (error) {
        console.error('Error fetching invoice details:', error);
        return resp.json({ status: 0, message: 'Error fetching invoice details' });
    }
};

export const invoiceDetails = async (req, resp) => {
    try {
        const { invoice_id } = req.body;

        const { isValid, errors } = validateFields(req.body, {
            invoice_id: ["required"]
        });

        if (!isValid) {
            return resp.json({
                status: 0,
                code: 422,
                message: errors
            });
        }

        const data = await queryDB(`
            SELECT
                pci.invoice_id,
                pci.invoice_date,
                pci.currency,
                pci.price_details,
                pcb.user_name,
                pcb.booking_id,
                pci.amount,
                pcb.created_at,
                pcb.start_charging_level,
                pcb.end_charging_level,
                pcb.package_data,
                pcb.country_code, 
                pcb.contact_no, 
                pcb.address,
                (
                    SELECT coupan_percentage
                    FROM coupon_usage
                    WHERE booking_id = pci.request_id
                    LIMIT 1
                ) AS discount,
                (
                    SELECT portable_price
                    FROM booking_price
                    LIMIT 1
                ) AS booking_price

            FROM portable_charger_invoice AS pci
            LEFT JOIN portable_charger_booking AS pcb
                ON pcb.booking_id = pci.request_id
            WHERE pci.invoice_id = ?
            LIMIT 1
        `, [invoice_id]);

        if (!data) {
            return resp.json({
                status: 0,
                code: 404,
                message: ["Invoice not found."]
            });
        }

        //----------------------------------------
        // Parse JSON columns
        //----------------------------------------

        let packageData = data.package_data || {};
        let priceDetails = {};

        // try {
        //     packageData = data.package_data
        //         ? JSON.parse(data.package_data)
        //         : {};
        // } catch (e) {
        //     packageData = {};
        // }

        try {
            priceDetails = data.price_details
                ? JSON.parse(data.price_details)
                : {};
        } catch (e) {
            priceDetails = {};
        }

        //----------------------------------------
        // NEW Invoice (price_details available)
        //----------------------------------------

        if (Object.keys(priceDetails).length > 0) {

            data.amount = Number(priceDetails.amount || 0);
            data.discount = Number(priceDetails.discount_prcnt || 0);

            data.kw = Number(priceDetails.kw_consume || 0);
            data.price_per_unit = Number(priceDetails.price_per_unit || 0);
            data.service_fee = Number(priceDetails.service_fee || 0);

            data.dis_price = Number(priceDetails.discount_amt || 0);
            data.t_vat_amt = Number(priceDetails.vat_amount || 0);
            data.price = Number(priceDetails.total_price || 0);

            // Additional breakdown
            data.kw_dewa_amt = data.kw * 0.44;
            data.kw_cpo_amt = data.kw * 0.26;

            data.delv_charge = data.service_fee;
        }

        //----------------------------------------
        // OLD Invoice (fallback)
        //----------------------------------------

        else {

            const today = moment('2025-07-17').format("YYYY-MM-DD");
            const bookingDate = moment(data.created_at).format("YYYY-MM-DD");

            data.kw = 25;

            if (bookingDate > today) {
                const chargeLevel =
                    Number(data.end_charging_level || 0) -
                    Number(data.start_charging_level || 0);

                const chargingPercent =
                    Math.floor(chargeLevel * 36) / 100;

                data.kw = chargeLevel + chargingPercent;
            }

            data.kw_dewa_amt = data.kw * 0.44;
            data.kw_cpo_amt = data.kw * 0.26;

            data.delv_charge =
                Number(data.booking_price) -
                (data.kw_dewa_amt + data.kw_cpo_amt);

            data.dis_price = 0;

            const bookingPrice = Number(data.booking_price || 0);
            const discount = Number(data.discount || 0);

            if (discount > 0) {

                if (discount !== 100) {

                    data.dis_price =
                        (bookingPrice * discount) / 100;

                    const total =
                        bookingPrice - data.dis_price;

                    data.t_vat_amt = (total * 18) / 100;

                    data.price = total + data.t_vat_amt;

                } else {

                    data.dis_price = bookingPrice;
                    data.t_vat_amt = 0;
                    data.price = 0;
                }

            } else {

                data.t_vat_amt =
                    (bookingPrice * 18) / 100;

                data.price =
                    bookingPrice + data.t_vat_amt;
            }

            data.amount = bookingPrice;

            data.price_per_unit =
                Number(packageData.price_per_unit || 0);

            data.service_fee =
                Number(packageData.service_fee || 0);
        }

        //----------------------------------------
        // Extra response fields
        //----------------------------------------

        data.package_data = {
            ...packageData,
            charging_fee: packageData.charging_fees || 0,
            charging_capacity: Number(packageData.charging_capacity || 0),
            price_per_unit: Number(packageData.price_per_unit || 0),
            amount: data.price_details.amount || 0,
            discount: packageData.coupon_discount || 0,
        };
        data.price_details = priceDetails;
        data.vat_percetange = '18%';
        if (data.package_data) {
            data.price = data.package_data.amount;
            data.discount_amt = data.package_data.discount;
            // data.vat_percetange = data.package_data.gst_percentage;
            data.vat_amount = data.package_data.gst_amount;
        }

        return resp.json({
            message: [
                "Mobile EV Charging Invoice Details fetched successfully!"
            ],
            data,
            status: 1,
            code: 200
        });

    } catch (error) {

        console.error("Error fetching invoice details:", error);

        return resp.json({
            status: 0,
            code: 500,
            message: ["Error fetching invoice details"]
        });
    }
};

/* Slot */
export const slotList = async (req, resp) => {
    try {
        const { page_no, search_text = '', start_date, end_date } = req.body;

        const { isValid, errors } = validateFields(req.body, {
            page_no: ["required"]
        });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });
        let slot_date = moment().format("YYYY-MM-DD");

        const params = {
            tableName: 'portable_charger_slot',
            columns: `slot_id, slot_date, start_time, end_time, booking_limit, status, 
                (SELECT COUNT(id) FROM portable_charger_booking AS pod WHERE pod.slot_time = portable_charger_slot.start_time AND pod.slot_date = portable_charger_slot.slot_date AND status NOT IN ("C")) AS slot_booking_count
            `,
            sortColumn: 'slot_date DESC, start_time ASC',
            sortOrder: '',
            page_no,
            limit: 10,
            liveSearchFields: ['slot_id',],
            liveSearchTexts: [search_text,],
            whereField: [],
            whereValue: [],
            whereOperator: []
        };
        if (start_date && end_date) {
            const start = moment(start_date, "YYYY-MM-DD").format("YYYY-MM-DD");
            const end = moment(end_date, "YYYY-MM-DD").format("YYYY-MM-DD");

            params.whereField.push('slot_date', 'slot_date');
            params.whereValue.push(start, end);
            params.whereOperator.push('>=', '<=');
        }
        const result = await getPaginatedData(params);
        const formattedData = result.data.map((item) => ({
            slot_id: item.slot_id,
            slot_date: moment(item.slot_date, "DD-MM-YYYY").format('YYYY-MM-DD'),
            booking_limit: item.booking_limit,
            status: item.status,
            slot_booking_count: item.slot_booking_count,
            timing: `${item.start_time} - ${item.end_time}`
        }));
        return resp.json({
            status: 1,
            code: 200,
            message: ["Mobile EV Charging Slot List fetched successfully!"],
            data: formattedData,
            total_page: result.totalPage,
            total: result.total,
        });
    } catch (error) {
        console.error('Error fetching slot list:', error);
        return resp.json({ status: 0, message: 'Error fetching charger lists' });
    }
};

export const slotDetails = async (req, resp) => {
    try {
        const { slot_id, slot_date } = req.body;
        const { isValid, errors } = validateFields(req.body, { slot_date: ["required"] });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const [slotDetails] = await db.execute(`
            SELECT 
                id, slot_id,  start_time, end_time, booking_limit, status, 
                (SELECT COUNT(id) FROM portable_charger_booking AS pod WHERE pod.slot_time = portable_charger_slot.start_time AND pod.slot_date = portable_charger_slot.slot_date AND status NOT IN ("PU", "C", "RO")) AS slot_booking_count,
                ${formatDateInQuery(['slot_date'])}
            FROM 
                portable_charger_slot 
            WHERE 
                slot_date = ?`,
            [slot_date]
        );
        return resp.json({
            status: 1,
            code: 200,
            message: ["Mobile EV Charging Slot Details fetched successfully!"],
            data: slotDetails,

        });
    } catch (error) {
        console.error('Error fetching slot list:', error);
        return resp.json({ status: 0, message: 'Error fetching charger lists' });
    }
};

export const addSlot = async (req, resp) => {
    try {
        const { slot_date, start_time, end_time, booking_limit, status = 1 } = req.body;
        const { isValid, errors } = validateFields(req.body, { slot_date: ["required"], start_time: ["required"], end_time: ["required"], booking_limit: ["required"], });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        if (!Array.isArray(start_time) || !Array.isArray(end_time) || !Array.isArray(booking_limit) || !Array.isArray(status)) {
            return resp.json({ status: 0, code: 422, message: 'Input data must be in array format.' });
        }
        if (start_time.length !== end_time.length || end_time.length !== booking_limit.length || booking_limit.length !== status.length) {
            return resp.json({ status: 0, code: 422, message: 'All input arrays must have the same length.' });
        }

        const values = []; const placeholders = [];
        const fSlotDate = moment(slot_date, "DD-MM-YYYY").format("YYYY-MM-DD");
        for (let i = 0; i < start_time.length; i++) {
            const slotId = `PTS${generateUniqueId({ length: 6 })}`;
            values.push(slotId, fSlotDate, convertTo24HourFormat(start_time[i]), convertTo24HourFormat(end_time[i]), booking_limit[i], status[i]);
            placeholders.push('(?, ?, ?, ?, ?, ?)');
        }

        const query = `INSERT INTO portable_charger_slot (slot_id, slot_date, start_time, end_time, booking_limit, status) VALUES ${placeholders.join(', ')}`;
        const [insert] = await db.execute(query, values);

        return resp.json({
            code: 200,
            message: insert.affectedRows > 0 ? ['Slots added successfully!'] : ['Oops! Something went wrong. Please try again.'],
            status: insert.affectedRows > 0 ? 1 : 0
        });
    } catch (error) {
        console.error('Something went wrong:', error);
        resp.json({ message: 'Something went wrong' });
    }
};

export const editSlot = asyncHandler(async (req, resp) => {
    const { slot_id, slot_date, start_time, end_time, booking_limit, status } = req.body;
    const { isValid, errors } = validateFields(req.body, {
        slot_id: ["required"],
        slot_date: ["required"],
        start_time: ["required"],
        end_time: ["required"],
        booking_limit: ["required"],
    });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    if (!Array.isArray(slot_id) || !Array.isArray(start_time) || !Array.isArray(end_time) || !Array.isArray(booking_limit) || !Array.isArray(status)
    ) {
        return resp.json({ status: 0, code: 422, message: "Input data must be in array format." });
    }
    if (
        start_time.length !== end_time.length || end_time.length !== booking_limit.length || booking_limit.length !== status.length
    ) {
        return resp.json({ status: 0, code: 422, message: "All input arrays must have the same length." });
    }

    let fSlotDate = moment(slot_date, "DD-MM-YYYY").format("YYYY-MM-DD");
    let errMsg = [];

    //  Fetch existing slots for the given date
    const [existingSlots] = await db.execute("SELECT slot_id FROM portable_charger_slot WHERE slot_date = ?", [fSlotDate]);
    const existingSlotIds = existingSlots.map((slot) => slot.slot_id);

    // Determine slots to delete
    const slotsToDelete = existingSlotIds.filter((id) => !slot_id.includes(id));

    //Delete slots that are no longer needed
    for (let id of slotsToDelete) {
        const [deleteResult] = await db.execute("DELETE FROM portable_charger_slot WHERE slot_id = ?", [id]);

        if (deleteResult.affectedRows === 0) {
            errMsg.push(`Failed to delete slot with id ${id}.`);
        }
    }
    // Update or insert slots
    for (let i = 0; i < start_time.length; i++) {
        const updates = {
            slot_date: fSlotDate,
            start_time: convertTo24HourFormat(start_time[i]),
            end_time: convertTo24HourFormat(end_time[i]),
            booking_limit: booking_limit[i],
            status: status[i],
        };

        if (slot_id[i]) {
            // Update existing slot
            const [updateResult] = await db.execute(`UPDATE portable_charger_slot SET start_time = ?, end_time = ?, booking_limit = ?, status = ? 
                  WHERE slot_id = ? AND slot_date = ?`,
                [
                    updates.start_time,
                    updates.end_time,
                    updates.booking_limit,
                    updates.status,
                    slot_id[i],
                    fSlotDate,
                ]
            );
            if (updateResult.affectedRows === 0)
                errMsg.push(`Failed to update ${start_time[i]} for slot_date ${fSlotDate}.`);
        } else {
            // Insert new slot
            const newSlotId = `PST${generateUniqueId({ length: 6 })}`;
            const [insertResult] = await db.execute(`INSERT INTO portable_charger_slot (slot_id, slot_date, start_time, end_time, booking_limit, status)  VALUES (?, ?, ?, ?, ?, ?)`,
                [
                    newSlotId,
                    fSlotDate,
                    updates.start_time,
                    updates.end_time,
                    updates.booking_limit,
                    updates.status,
                ]
            );
            if (insertResult.affectedRows === 0)
                errMsg.push(`Failed to add ${start_time[i]} for slot_date ${fSlotDate}.`);
        }
    }

    if (errMsg.length > 0) {
        return resp.json({ status: 0, code: 400, message: errMsg.join(" | ") });
    }

    return resp.json({ code: 200, message: "Slots updated successfully!", status: 1 });
});

export const deleteSlot = async (req, resp) => {
    try {
        const { slot_date } = req.body;


        const { isValid, errors } = validateFields(req.body, {
            slot_date: ["required"]
        });

        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const [del] = await db.execute(`DELETE FROM portable_charger_slot WHERE slot_date = ?`, [slot_date]);

        return resp.json({
            code: 200,
            message: del.affectedRows > 0 ? ['Time Slot deleted successfully!'] : ['Oops! Something went wrong. Please try again.'],
            status: del.affectedRows > 0 ? 1 : 0
        });
    } catch (err) {
        console.error('Error deleting time slot', err);
        return resp.json({ status: 0, message: 'Error deleting time slot' });
    }
}

/* Assign Booking */
export const assignBooking = async (req, resp) => {
    const { rsa_id, booking_id } = mergeParam(req);
    const { isValid, errors } = validateFields(mergeParam(req), {
        rsa_id: ["required"],
        booking_id: ["required"],
    });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    try {
        const booking_data = await queryDB(`SELECT rider_id, rsa_id, slot_date, slot_time, (select fcm_token from riders as r where r.rider_id = portable_charger_booking.rider_id ) as fcm_token FROM portable_charger_booking WHERE booking_id = ?
        `, [booking_id]);

        if (!booking_data) {
            return resp.json({ message: `Sorry no booking found with this booking id ${booking_id}`, status: 0, code: 404 });
        }
        const rsa = await queryDB(`SELECT rsa_name, email, fcm_token FROM rsa WHERE rsa_id = ?`, [rsa_id]);
        if (rsa_id == booking_data.rsa_id) {
            return resp.json({ message:[ `The booking is already assigned to Driver Name ${rsa.rsa_name}. Would you like to assign it to another driver?`], status: 0, code: 404 });
        }
        const slotDateTime = moment(booking_data.slot_date).format('YYYY-MM-DD') + ' ' + booking_data.slot_time;
        await insertRecord('portable_charger_booking_assign',
            ['order_id', 'rsa_id', 'rider_id', 'slot_date_time', 'status'], [booking_id, rsa_id, booking_data.rider_id, slotDateTime, 0]
        );
        await db.execute(`DELETE FROM portable_charger_booking_assign WHERE order_id = ? AND rsa_id = ?`, [booking_id, booking_data.rsa_id]);
        await updateRecord('portable_charger_booking', { rsa_id: rsa_id }, ['booking_id'], [booking_id]);

        const href = 'portable_charger_booking/' + booking_id;
        const heading = 'Booking Assigned!';
        const desc = `Booking Assigned : ${booking_id}`; //`Your Charging Booking has been assigned to Driver by PlusX admin with booking id : ${booking_id}`;
        // createNotification(heading, desc, 'Portable Charging Booking', 'Rider', 'Admin', '', booking_data.rider_id, href);
        // /pushNotification(booking_data.fcm_token, heading, desc, 'RDRFCM', href);

        const heading1 = 'Mobile EV Charging Booking!';
        const desc1 = `Booking Assigned : ${booking_id}`;
        createNotification(heading, desc1, 'Portable Charging Booking', 'RSA', 'Rider', booking_data.rider_id, rsa_id, href);
        pushNotification(rsa.fcm_token, heading1, desc1, 'RSAFCM', href);

        const htmlDriver = `<html>
            <body>
                <h4>Dear ${rsa.rsa_name},</h4>
                <p>A Booking of the mobile EV charging booking has been assigned to you.</p> 
                <p>Booking Details:</p>
                <p>Booking ID: ${booking_id}</p>
                <p>Date and Time of Service: ${moment(slotDateTime, 'YYYY-MM-DD HH:mm:ss').format('D MMM, YYYY, h:mm A')}</p>
                <p> Best regards,<br/>PlusX Electric Team </p>
            </body>
        </html>`;
        emailQueue.addEmail(rsa.email, 'PlusX Electric App: Booking Confirmation for Your Portable Charging Booking', htmlDriver);


        return resp.json({
            status: 1,
            code: 200,
            message: ["You have successfully assigned Charging booking."]
        });

    } catch (err) {

        console.error("Transaction failed:", err);
        return resp.json({ status: 0, code: 500, message: "Oops! There is something went wrong! Please Try Again" });
    } finally {

    }
};

// Assign Van / POD
export const chargingAssignVan = asyncHandler(async (req, resp) => {
    const params = mergeParam(req);
    const { booking_id, pod_id } = params;
    const { isValid, errors } = validateFields(params, { booking_id: ['required'], pod_id: ['required'] });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });
 
    const vanRow = await queryDB( `
        SELECT pod_id FROM pod_devices WHERE pod_id = ? AND status = 1 LIMIT 1`, [pod_id]
    );
    if (!vanRow) {
        return resp.json({ status: 0, code: 422, message: ['Invalid or inactive van selected.'] });
    }
    const booking = await queryDB(
        `SELECT booking_id, status, rsa_id FROM portable_charger_booking WHERE booking_id = ? LIMIT 1`,
        [ booking_id ]
    );
    if (!booking) {
        return resp.json({
            status  : 0, code : 404,
            message : [`Sorry no booking found with this booking id ${booking_id}`],
        });
    }
    if (booking.status !== 'CNF' && booking.status !== 'A') {
        return resp.json({ status: 0, code: 422, message: ['Cannot assign van to this booking.'] });
    }
    const assignedRsaId = String(booking.rsa_id ?? '').trim();
    if (!assignedRsaId) {
        return resp.json({ 
            status : 0, code : 422, message : ['Assign a driver to this booking before assigning a van.'],
        });
    }
    const driverAssign = await queryDB(
        `SELECT 1 AS ok FROM portable_charger_booking_assign WHERE order_id = ? AND rsa_id = ? LIMIT 1`,
        [booking_id, assignedRsaId]
    );
    if (!driverAssign) {
        return resp.json({
            status  : 0,
            code    : 422,
            message : ['No driver assignment found for this booking. Assign a driver first.'],
        });
    }
    await updateRecord('portable_charger_booking', { pod_id }, ['booking_id'], [booking_id] );
 
    return resp.json({ status : 1, code : 200, message : ['Van assigned successfully!'] });
});

/* Subscription */
export const subscriptionList = asyncHandler(async (req, resp) => {
    const { page_no, start_date, end_date, search_text = '' } = req.body;

    const whereFields = []
    const whereValues = []
    const whereOperators = []

    if (start_date && end_date) {
        const start = moment(start_date, "YYYY-MM-DD").format("YYYY-MM-DD");
        const end = moment(end_date, "YYYY-MM-DD").format("YYYY-MM-DD");

        whereFields.push('expiry_date', 'expiry_date');
        whereValues.push(start, end);
        whereOperators.push('>=', '<=');
    }
    const result = await getPaginatedData({
        tableName: 'portable_charger_subscriptions',
        columns: `subscription_id, amount, expiry_date, booking_limit, total_booking, payment_date,
            (SELECT rider_name FROM riders AS r WHERE r.rider_id = portable_charger_subscriptions.rider_id LIMIT 1) AS rider_name,
            (SELECT country_code FROM riders AS r WHERE r.rider_id = portable_charger_subscriptions.rider_id LIMIT 1) AS country_code,
            (SELECT rider_mobile FROM riders AS r WHERE r.rider_id = portable_charger_subscriptions.rider_id LIMIT 1) AS rider_mobile
        `,
        sortColumn: 'id',
        sortOrder: 'DESC',
        liveSearchFields: ['subscription_id'],
        liveSearchTexts: [search_text],
        page_no,
        limit: 10,
        whereField: whereFields,
        whereValue: whereValues,
        whereOperator: whereOperators
    });

    return resp.json({
        status: 1,
        code: 200,
        message: "Subscription List fetch successfully!",
        data: result.data,
        total_page: result.totalPage,
        total: result.total,
    });
});

export const subscriptionDetail = asyncHandler(async (req, resp) => {
    const { subscription_id } = req.body;
    if (!subscription_id) return resp.json({ status: 0, code: 422, message: "Subscription Id is required" });

    const subscription = await queryDB(`
        SELECT 
            pcs.subscription_id, pcs.amount, pcs.expiry_date, pcs.booking_limit, pcs.total_booking, pcs.payment_date,
            r.rider_name, r.country_code, r.rider_mobile, ${formatDateTimeInQuery(['pcs.created_at'])}
        FROM 
            portable_charger_subscriptions pcs
        JOIN 
            riders r ON r.rider_id = pcs.rider_id
        WHERE 
            pcs.subscription_id = ? `,
        [subscription_id]);


    return resp.json({ status: 1, code: 200, data: subscription, message: "Subscription Detail fetch successfully!" });
});

/* Admin Cancel Booking */
export const adminCancelPCBooking = asyncHandler(async (req, resp) => {
    const { rider_id, booking_id, reason } = req.body;
    const { isValid, errors } = validateFields(req.body, { rider_id: ["required"], booking_id: ["required"], reason: ["required"] });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    const checkOrder = await queryDB(`
        SELECT 
            rsa_id, address, slot_date, slot_time, user_name, 
            concat( country_code, "-", contact_no) as contact_no, 
            (SELECT rd.rider_email FROM riders AS rd WHERE rd.rider_id = portable_charger_booking.rider_id) AS rider_email,
            (select fcm_token from riders as r where r.rider_id = portable_charger_booking.rider_id ) as fcm_token, 
            (select fcm_token from rsa where rsa.rsa_id = portable_charger_booking.rsa_id ) as rsa_fcm_token
        FROM 
            portable_charger_booking
        WHERE 
            booking_id = ? AND rider_id = ? AND status IN ('CNF','A','ER') 
        LIMIT 1
    `, [booking_id, rider_id]);

    if (!checkOrder) {
        return resp.json({ message: [`Sorry no booking found with this booking id ${booking_id}`], status: 0, code: 404 });
    }
    const insert = await db.execute(
        'INSERT INTO portable_charger_history (booking_id, rider_id, order_status, rsa_id, cancel_by, cancel_reason) VALUES (?, ?, "C", ?, "Admin", ?)',
        [booking_id, rider_id, checkOrder.rsa_id, reason]
    );
    if (insert.affectedRows == 0) return resp.json({ message: ['Oops! Something went wrong! Please Try Again'], status: 0, code: 200 });

    await updateRecord('portable_charger_booking', { status: 'C' }, ['booking_id'], [booking_id]);
    const href = `portable_charger_booking/${booking_id}`;
    const title = 'Mobile EV Charging Cancel!';
    const message = `We regret to inform you that your mobile EV charging booking (ID: ${booking_id}) has been cancelled by the admin.`;
    await createNotification(title, message, 'Portable Charging Booking', 'Rider', 'Rider', rider_id, rider_id, href);
    await pushNotification(checkOrder.fcm_token, title, message, 'RDRFCM', href);

    if (checkOrder.rsa_id) {
        await db.execute(`DELETE FROM portable_charger_booking_assign WHERE order_id=? AND rider_id=?`, [booking_id, rider_id]);
        await db.execute('UPDATE rsa SET running_order = running_order - 1 WHERE rsa_id = ?', [checkOrder.rsa_id]);

        const message1 = `A Booking of the mobile EV charging booking has been cancelled by admin with booking id : ${booking_id}`;
        await createNotification(title, message1, 'Portable Charging Booking', 'RSA', 'Rider', rider_id, checkOrder.rsa_id, href);
        await pushNotification(checkOrder.rsa_fcm_token, title, message1, 'RSAFCM', href);
    }

    const html = `<html>
        <body>
            <h4>Dear ${checkOrder.user_name},</h4>
            <p>We would like to inform you that your recent booking for the Mobile EV Charging Service with PlusX Electric has been cancelled.</p><br />
            <p>Booking Details:</p><br />
            <p>Booking ID    : ${booking_id}</p>
            <p>Date and Time : ${moment(`${checkOrder.slot_date} ${checkOrder.slot_time}`, 'YYYY-MM-DD HH:mm:ss').format('D MMM, YYYY, h:mm A')} </p>
            <p>Location      : ${checkOrder.address}</p> <br />
            <p>If you have any questions or wish to reschedule your booking, please don't hesitate to reach out to us through the PlusX Electric app or by contacting our support team.</p>
            <p>Thank you for choosing PlusX Electric. We look forward to serving you again in the future.</p><br />
            <p>Best regards,<br/> The PlusX Electric Team </p>
        </body>
    </html>`;
    emailQueue.addEmail(checkOrder.rider_email, `Booking Cancellation Confirmation - PlusX Electric Mobile EV Charging Service (Booking ID : ${booking_id} )`, html);

    const adminHtml = `<html>
        <body>
            <h4>Dear Admin,</h4>
            <p>This is to inform you that admin has cancelled a booking for the Mobile EV Charging Service. Please see the details below for record-keeping and any necessary follow-up.</p> <br />
            <p>Booking Details:</p><br />
            <p>User Name    : ${checkOrder.user_name}</p>
            <p>User Contact    : ${checkOrder.contact_no}</p>
            <p>Booking ID    : ${booking_id}</p>
            <p>Scheduled Date and Time : ${moment(`${checkOrder.slot_date} ${checkOrder.slot_time}`, 'YYYY-MM-DD HH:mm:ss').format('D MMM, YYYY, h:mm A')}</p> 
            <p>Location      : ${checkOrder.address}</p> <br />
            <p>Thank you for your attention to this update.</p><br />
            <p>Best regards,<br/> The PlusX Electric Team </p>
        </body>
    </html>`;
    emailQueue.addEmail(process.env.MAIL_POD_ADMIN, `Mobile EV Charging Service Booking Cancellation ( :Booking ID : ${booking_id} )`, adminHtml);

    return resp.json({ message: ['Booking has been cancelled successfully!'], status: 1, code: 200 });
});

export const customerChargerBookingList = async (req, resp) => {
    try {
        const { page_no, customerId, status, start_date, end_date, search_text = '', scheduleFilters } = req.body;

        const { isValid, errors } = validateFields(req.body, {
            customerId: ["required"],
            page_no: ["required"]
        });

        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const params = {
            tableName: 'portable_charger_booking',
            columns: `booking_id, rider_id, rsa_id, charger_id, vehicle_id, service_name, service_price, service_type, user_name, country_code, contact_no, status, rescheduled_booking, 
            (select rsa_name from rsa where rsa.rsa_id = portable_charger_booking.rsa_id) as rsa_name, 
                ${formatDateInQuery(['slot_date'])}, concat(slot_date, " ", slot_time) as slot_time, ${formatDateTimeInQuery(['created_at'])}`,
            sortColumn: 'slot_date',
            sortOrder: 'DESC',
            page_no,
            limit: 10,
            liveSearchFields: ['booking_id', 'user_name', 'service_name'],
            liveSearchTexts: [search_text, search_text, search_text],
            whereField: ['rider_id', 'status'],
            whereValue: [customerId, 'PNR'],
            whereOperator: ['=', "!="]
        };
        if (start_date && end_date) {

            const startToday = new Date(start_date);
            const startFormattedDate = `${startToday.getFullYear()}-${(startToday.getMonth() + 1).toString()
                .padStart(2, '0')}-${startToday.getDate().toString().padStart(2, '0')}`;

            const givenStartDateTime = startFormattedDate + ' 00:00:01';
            const modifiedStartDateTime = moment(givenStartDateTime).subtract(4, 'hours');
            const start = modifiedStartDateTime.format('YYYY-MM-DD HH:mm:ss')

            const endToday = new Date(end_date);
            const formattedEndDate = `${endToday.getFullYear()}-${(endToday.getMonth() + 1).toString()
                .padStart(2, '0')}-${endToday.getDate().toString().padStart(2, '0')}`;
            const end = formattedEndDate + ' 19:59:59';

            params.whereField.push('created_at', 'created_at');
            params.whereValue.push(start, end);
            params.whereOperator.push('>=', '<=');
        }
        if (scheduleFilters.start_date && scheduleFilters.end_date) {

            const schStart = moment(scheduleFilters.start_date).format("YYYY-MM-DD");
            const schEnd = moment(scheduleFilters.end_date, "YYYY-MM-DD").format("YYYY-MM-DD");

            params.whereField.push('slot_date', 'slot_date');
            params.whereValue.push(schStart, schEnd);
            params.whereOperator.push('>=', '<=');
        }
        if (status) {
            params.whereField.push('status');
            params.whereValue.push(status);
            params.whereOperator.push('=');
        }
        const result = await getPaginatedData(params);

        return resp.json({
            status: 1,
            code: 200,
            message: ["Customer Charging Booking List fetched successfully!"],
            data: result.data,
            total_page: result.totalPage,
            total: result.total,
        });
    } catch (error) {
        console.error('Error fetching charger booking list:', error);
        return resp.json({ status: 0, message: 'Error fetching charger booking lists' });
    }
};
export const failedChargerBookingList = async (req, resp) => {
    try {
        const { page_no, start_date, end_date, search_text = '', scheduleFilters } = req.body;

        const { isValid, errors } = validateFields(req.body, {
            page_no: ["required"]
        });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const params = {
            tableName: 'failed_portable_charger_booking',
            columns: `booking_id, user_name, status, ${formatDateInQuery(['slot_date'])}, concat(slot_date, " ", slot_time) as slot_time, ${formatDateTimeInQuery(['created_at'])}`,
            sortColumn: 'id',
            sortOrder: 'DESC',
            page_no,
            limit: 10,
            liveSearchFields: ['booking_id', 'user_name'],
            liveSearchTexts: [search_text, search_text],
            whereField: [],
            whereValue: [],
            whereOperator: [],
            whereField: [],
            whereValue: [],
            whereOperator: []
        };
        if (start_date && end_date) {

            const startToday = new Date(start_date);
            const startFormattedDate = `${startToday.getFullYear()}-${(startToday.getMonth() + 1).toString()
                .padStart(2, '0')}-${startToday.getDate().toString().padStart(2, '0')}`;

            const givenStartDateTime = startFormattedDate + ' 00:00:01';
            const modifiedStartDateTime = moment(givenStartDateTime).subtract(4, 'hours');
            const start = modifiedStartDateTime.format('YYYY-MM-DD HH:mm:ss')

            const endToday = new Date(end_date);
            const formattedEndDate = `${endToday.getFullYear()}-${(endToday.getMonth() + 1).toString()
                .padStart(2, '0')}-${endToday.getDate().toString().padStart(2, '0')}`;
            const end = formattedEndDate + ' 19:59:59';

            params.whereField.push('created_at', 'created_at');
            params.whereValue.push(start, end);
            params.whereOperator.push('>=', '<=');
        }
        if (scheduleFilters.start_date && scheduleFilters.end_date) {

            const schStart = moment(scheduleFilters.start_date).format("YYYY-MM-DD");
            const schEnd = moment(scheduleFilters.end_date, "YYYY-MM-DD").format("YYYY-MM-DD");

            params.whereField.push('slot_date', 'slot_date');
            params.whereValue.push(schStart, schEnd);
            params.whereOperator.push('>=', '<=');
        }
        const result = await getPaginatedData(params);

        return resp.json({
            status: 1,
            code: 200,
            message: ["Failed Charging Booking List fetched successfully!"],
            data: result.data,
            total_page: result.totalPage,
            total: result.total,
        });
    } catch (error) {
        console.error('Error fetching charger booking list:', error);
        return resp.json({ status: 0, message: 'Error fetching charger booking lists' });
    }
};
export const failedchargerBookingDetails = async (req, resp) => {
    try {
        const { booking_id } = req.body;

        if (!booking_id) {
            return resp.json({ status: 0, code: 400, message: 'Booking ID is required.' });
        }
        const [[bookingResult]] = await db.execute(`
            SELECT 
                booking_id, rider_id, ${formatDateTimeInQuery(['created_at'])}, user_name, country_code, contact_no, status, address, latitude, longitude, service_name, service_price, service_type, service_feature, ${formatDateInQuery(['slot_date'])}, slot_time, parking_number, parking_floor, vehicle_data
            FROM 
                failed_portable_charger_booking 
            WHERE 
                booking_id = ?`,
            [booking_id]
        );
        if (bookingResult.length === 0) {
            return resp.json({
                status: 0,
                code: 404,
                message: 'Booking not found.',
            });
        }
        return resp.json({
            status: 1,
            code: 200,
            message: ["failed Booking details fetched successfully!"],
            data: bookingResult,
        });
    } catch (error) {
        console.error('Error fetching booking details:', error);
        return resp.json({
            status: 0,
            code: 500,
            message: 'Error fetching booking details'
        });
    }
};

export const AddChargingPackage = asyncHandler(async (req, resp) => {
    try {

        const {
            package_name,
            charging_capacity,
            price_per_unit,
            service_fee
        } = req.body;

        const { isValid, errors } = validateFields(
            {
                package_name,
                charging_capacity,
                price_per_unit,
                service_fee
            },
            {
                package_name: ["required"],
                charging_capacity: ["required"],
                price_per_unit: ["required"],
                service_fee: ["required"]
            }
        );

        if (!isValid)
            return resp.json({ status: 0, code: 422, message: errors });

        const [checkPackage] = await db.execute(
            "SELECT id FROM home_ev_charging_packages WHERE package_name=? AND is_deleted=0",
            [package_name]
        );

        if (checkPackage.length > 0)
            return resp.json({
                status: 0,
                message: "Package already exists."
            });
        const [lastIdResult] = await db.execute("SELECT IFNULL(MAX(id), 0) AS lastId FROM home_ev_charging_packages");

        const package_id = `PKG${1401 + lastIdResult[0].lastId}`;
        const insert = await insertRecord(
            "home_ev_charging_packages",
            [
                "package_id",
                "package_name",
                "charging_capacity",
                "price_per_unit",
                "service_fee"
            ],
            [
                package_id,
                package_name,
                charging_capacity,
                price_per_unit,
                service_fee
            ]
        );

        return resp.json({
            status: insert.affectedRows ? 1 : 0,
            code: 200,
            message: insert.affectedRows
                ? "Charging package added successfully."
                : "Failed to add package."
        });

    } catch (error) {
        console.log(error)
        tryCatchErrorHandler(req.originalUrl, error, resp, "Something went wrong");
    }
});

export const ChargingPackageList = asyncHandler(async (req, resp) => {
    try {
        const { page_no, search_text = '' } = req.body;

        const { isValid, errors } = validateFields(req.body, {
            page_no: ["required"]
        });

        if (!isValid) {
            return resp.json({
                status: 0,
                code: 422,
                message: errors
            });
        }

        const result = await getPaginatedData({
            tableName: 'home_ev_charging_packages',
            columns: `
                id,
                package_id,
                package_name,
                CAST(charging_capacity AS UNSIGNED) AS charging_capacity,
                CAST(price_per_unit AS UNSIGNED) AS price_per_unit,
                service_fee,
                status
            `,
            sortColumn: 'id',
            sortOrder: 'DESC',
            page_no,
            limit: 10,
            liveSearchFields: ['package_id', 'package_name'],
            liveSearchTexts: [search_text, search_text],
            whereField: ['is_deleted'],
            whereValue: [0],
        });

        return resp.json({
            status: 1,
            code: 200,
            message: ["Charging Package List fetched successfully!"],
            data: result.data,
            total_page: result.totalPage,
            total: result.total
        });

    } catch (error) {
        console.error("Error fetching charging package list:", error);
        tryCatchErrorHandler(req.originalUrl, error, resp, "Something went wrong");
    }
});

export const ChargingPackageDetails = asyncHandler(async (req, resp) => {

    try {

        const { id } = mergeParam(req);

        const packageData = await db.execute(
            `SELECT * FROM home_ev_charging_packages
             WHERE package_id=? AND is_deleted=0`,
            [id]
        );

        if (!packageData.length)
            return resp.json({
                status: 0,
                message: "Package not found."
            });

        return resp.json({
            status: 1,
            code: 200,
            data: packageData[0]
        });

    } catch (error) {

        tryCatchErrorHandler(req.originalUrl, error, resp, "Something went wrong");

    }

});

export const UpdateChargingPackage = asyncHandler(async (req, resp) => {

    try {

        const {
            package_id,
            package_name,
            charging_capacity,
            price_per_unit,
            service_fee
        } = mergeParam(req);

        const { isValid, errors } = validateFields(
            {
                package_id,
                package_name,
                charging_capacity,
                price_per_unit,
                service_fee
            },
            {
                package_id: ["required"],
                package_name: ["required"],
                charging_capacity: ["required"],
                price_per_unit: ["required"],
                service_fee: ["required"]
            }
        );

        if (!isValid)
            return resp.json({
                status: 0,
                code: 422,
                message: errors
            });

        await updateRecord(
            "home_ev_charging_packages",
            {
                package_name,
                charging_capacity,
                price_per_unit,
                service_fee
            },
            ["package_id"],
            [package_id]
        );

        return resp.json({
            status: 1,
            code: 200,
            message: "Package updated successfully."
        });

    } catch (error) {

        tryCatchErrorHandler(req.originalUrl, error, resp, "Something went wrong");

    }

});

export const deletePackage = async (req, resp) => {
    try {
        const { package_id } = req.body;


        const { isValid, errors } = validateFields(req.body, {
            package_id: ["required"]
        });

        if (!isValid) {
            return resp.json({
                status: 0,
                code: 422,
                message: errors
            });
        }

        const [del] = await db.execute(
            `UPDATE home_ev_charging_packages
             SET is_deleted = 1
             WHERE package_id = ?`,
            [package_id]
        );

        return resp.json({
            code: 200,
            message: del.affectedRows > 0
                ? ['Charging Package deleted successfully!']
                : ['Oops! Something went wrong. Please try again.'],
            status: del.affectedRows > 0 ? 1 : 0
        });

    } catch (err) {
        console.error('Error deleting charging package', err);

        return resp.json({
            status: 0,
            message: 'Error deleting charging package'
        });
    }
};