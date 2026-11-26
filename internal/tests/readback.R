directory <- commandArgs(trailingOnly = TRUE)[1]
results <- jsonlite::fromJSON(file.path(directory, "results.json"))
for (i in seq_len(nrow(results))) {
    if (nzchar(results$error[i])) {
        next
    }
    file <- results$file[i]
    results$error[i] <- tryCatch({
        data <- switch(results$target[i],
            sav =, zsav = haven::read_sav(file), por = haven::read_por(file),
            dta = haven::read_dta(file),
            xpt = haven::read_xpt(file), xlsx = readxl::read_xlsx(file),
            xml = DDIwR::convert(file), rds = readRDS(file))
        if (results$source[i] == "por") {
            stopifnot(identical(names(data), "ANSWER"), identical(as.numeric(data[[1]]), c(1, 2)))
        } else {
            stopifnot(identical(tolower(names(data)), c("id", "grp")),
                identical(as.numeric(data[[1]]), as.numeric(1:15)),
                identical(as.numeric(data[[2]]), rep(c(1, 2, 3), 5)))
        }
        ""
    }, error = conditionMessage)
}
write.csv(results, file.path(directory, "results.csv"), row.names = FALSE)
failed <- nzchar(results$error)
print(results[failed, c("source", "target", "error")], row.names = FALSE)
cat(sum(!failed), "passed,", sum(failed), "failed\n")
for (format in c("rds", "xml", "dta")) {
    response <- haven::read_sav(file.path(directory, paste0("back-", format, ".sav")), user_na = TRUE)[[2]]
    refused <- unname(attr(response, "labels")["Refused"])
    stopifnot(identical(attr(response, "label"), "Survey response"),
        identical(attr(response, "labels"), c(Yes = 1, No = 2, Refused = refused)),
        identical(attr(response, "na_values"), refused),
        identical(as.numeric(response), c(1, 2, refused, NA_real_)))
    if (format != "dta") {
        stopifnot(identical(refused, 97))
    }
}
cat("3 labelled and user-missing SPSS round trips passed\n")
formats <- c("sav", "zsav", "por")
for (source in formats) {
    for (target in setdiff(formats, source)) {
        file <- file.path(directory, paste0(source, "-to-", target, ".", target))
        if (target == "por") {
            data <- haven::read_por(file, user_na = TRUE)
        } else {
            signature <- rawToChar(readBin(file, "raw", n = 4L))
            stopifnot(identical(signature, if (target == "sav") "$FL2" else "$FL3"))
            data <- haven::read_sav(file, user_na = TRUE)
        }
        response <- data[[2]]
        stopifnot(identical(tolower(names(data)), c("id", "response")),
            identical(as.numeric(data[[1]]), as.numeric(1:4)),
            identical(as.numeric(response), c(1, 2, 97, NA_real_)),
            identical(attr(response, "label"), "Survey response"),
            identical(attr(response, "labels"), c(Yes = 1, No = 2, Refused = 97)),
            identical(attr(response, "na_values"), 97))
    }
}
cat("6 direct SPSS conversions verified with haven, including compression and missing codes\n")
quit(status = as.integer(any(failed)))
