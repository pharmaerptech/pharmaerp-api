import ApiError from "../../../../utils/ApiError.js";
import { getISTDayBounds, toValidISTInstant } from "../../../../utils/istDate.js";

export const validateVoucherDate = (date) => {
  const raw = typeof date === "string" ? date.trim() : date;
  const parsedDate =
    typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw)
      ? toValidISTInstant(raw)
      : new Date(date);
  if (Number.isNaN(parsedDate.getTime())) {
    throw new ApiError(400, "Invalid voucher date format");
  }

  const { endOfDay } = getISTDayBounds(new Date());
  if (parsedDate > endOfDay) {
    throw new ApiError(400, "Voucher date cannot be in the future");
  }

  return parsedDate;
};

export default validateVoucherDate;
