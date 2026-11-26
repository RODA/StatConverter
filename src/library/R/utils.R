# Attach a dedicated helper environment to keep functions off .GlobalEnv
if (!is.element("StatConverter", search())) {
    attach(NULL, name = "StatConverter")
}

env <- as.environment("StatConverter")

## Debug logging to the user's home directory
# .sc_log_file <- file.path(path.expand("~"), "statconverter-debug.log")
# .sc_log <- function(...) {
#     ts <- format(Sys.time(), "%Y-%m-%d %H:%M:%S")
#     cat(ts, "|", ..., "\n", file = .sc_log_file, append = TRUE, sep = "")
# }

env$run_cmd <- local({
    mp_env <- as.environment("StatConverter")
    function(cmd, return = TRUE) {
        # .sc_log("run_cmd input: ", cmd)
        tc <- tryCatch({
            ex <- parse(text = cmd)
            # .sc_log("parsed expressions: ", length(ex))

            # Evaluate all expressions; keep the value of the last one
            val <- NULL
            if (isTRUE(return)) {
                for (i in seq_along(ex)) {
                    # .sc_log("eval expr ", i, ": ", deparse(ex[[i]]))
                    val <- eval(ex[[i]], envir = mp_env)
                }

                # Heuristic: if the last top-level expression is an assignment, suppress result
                last <- ex[[length(ex)]]
                if (is.call(last) && identical(as.character(last[[1]]), "<-")) {
                    val <- NULL
                }
                # also handle "=" assignment at top-level (rare, but possible)
                if (is.call(last) && identical(as.character(last[[1]]), "=")) {
                    val <- NULL
                }
            } else {
                for (i in seq_along(ex)) {
                    # .sc_log("eval expr (no return) ", i, ": ", deparse(ex[[i]]))
                    eval(ex[[i]], envir = mp_env)
                }
            }

            # .sc_log("run_cmd ok")
            list(ok = TRUE, result = val)
        }, error = function(e) {
            # .sc_log("run_cmd error: ", conditionMessage(e))
            list(ok = FALSE, error = conditionMessage(e))
        })

        jsonlite::toJSON(
            tc,
            auto_unbox = TRUE,
            null = "null"
        )
    }
})

env$dataset_metadata <- function(dataset) {
    if (!is.data.frame(dataset)) {
        stop("The source file contains no readable dataset.")
    }
    lapply(seq_along(dataset), function(i) {
        name <- names(dataset)[i]
        column <- dataset[[i]]
        labels <- attr(column, "labels", exact = TRUE)
        values <- list()
        if (length(labels) && !is.null(names(labels))) {
            values <- as.list(names(labels))
            names(values) <- as.character(unname(labels))
        }
        label <- attr(column, "label", exact = TRUE)
        list(name = name, label = if (length(label)) as.character(label[[1]]), values = values)
    })
}


# Apply the same row/column expressions as subset.data.frame. Base row indexing
# drops custom attributes on plain vectors, so keep the selected columns' metadata.
env$subset_spss <- function(data, subset, select) {
    columns <- if (missing(select)) seq_along(data) else {
        positions <- setNames(as.list(seq_along(data)), names(data))
        eval(substitute(select), positions, parent.frame())
    }
    selected <- data[, columns, drop = FALSE]
    if (missing(subset)) {
        return(selected)
    }
    rows <- eval(substitute(subset), data, parent.frame())
    if (!is.logical(rows)) {
        stop("Case selection must return a logical vector.")
    }
    result <- selected[rows & !is.na(rows), , drop = FALSE]
    variable_attributes <- c("label", "labels", "na_values", "na_range", "format.spss",
        "width", "display_width", "spss.attributes", "spss_metadata", "measurement", "decimals")
    for (i in seq_along(result)) {
        metadata <- attributes(selected[[i]])
        for (key in intersect(names(metadata), variable_attributes)) {
            attr(result[[i]], key) <- metadata[[key]]
        }
    }
    result
}

# An external-data DDI codebook uses a CSV with the same stem. Inspect only
# the markup. The replacement decision must never deserialize the old dataset.
env$uses_external_csv <- function(file) {
    doc <- tryCatch(xml2::read_xml(file, options = c("NONET", "HUGE")), error = function(e) NULL)
    if (is.null(doc)) {
        return(FALSE)
    }
    descriptor <- "/*[local-name()='codeBook']/*[local-name()='fileDscr']"
    raw <- paste0(descriptor, "/*[local-name()='notes' and @ID='rawdata' and contains(@subject,'serialized')]")
    length(xml2::xml_find_all(doc, descriptor)) > 0L && !length(xml2::xml_find_all(doc, raw))
}

env$prepare_spss_missing <- function(x, name) {
    codes <- unique(attr(x, "na_values", exact = TRUE))
    bounds <- attr(x, "na_range", exact = TRUE)
    if (!length(codes) && !length(bounds)) {
        return(x)
    }
    fail <- function() stop(sprintf(
        "SPSS cannot preserve the user-missing definition for '%s'. Use at most three distinct codes, or a numeric range and one additional code.", name
    ), call. = FALSE)
    if (anyNA(codes)) {
        fail()
    }
    if (length(bounds)) {
        if (!is.numeric(bounds) || is.character(x) || length(bounds) != 2L ||
            anyNA(bounds) || bounds[1] > bounds[2]) {
            fail()
        }
        if (bounds[1] == bounds[2]) {
            codes <- unique(c(codes, bounds[1]))
            bounds <- NULL
        } else {
            codes <- codes[codes < bounds[1] | codes > bounds[2]]
        }
    }
    if (length(codes) > (if (length(bounds)) 1L else 3L)) {
        fail()
    }
    attr(x, "na_range") <- bounds
    attr(x, "na_values") <- if (length(codes)) codes
    x
}

# Keep DDIwR responsible for reading, recoding and writing the destination format.
env$export_dataset <- function(from, to, ...) {
    input <- tolower(tools::file_ext(from))
    output <- tolower(tools::file_ext(to))
    options <- list(...)
    read_input <- function() {
        args <- options[intersect(names(options), c("encoding", "recode", "harmonize", "chartonum"))]
        do.call(DDIwR::convert, c(list(from = from, declared = FALSE), args))
    }

    spss <- is.element(output, c("sav", "zsav", "por"))
    if (spss || (is.element(input, c("rds", "xml")) && output == "dta")) {
        data <- read_input()
        if (!is.data.frame(data)) {
            stop("The source file contains no readable dataset.")
        }
        # Serialized haven vectors carry vctrs dispatch classes even when haven is
        # absent. DDIwR consumes the storage vector and its label/missing attributes.
        for (i in seq_along(data)) {
            x <- data[[i]]
            if (inherits(x, "haven_labelled")) {
                class(x) <- setdiff(class(x), c("haven_labelled_spss", "haven_labelled", "vctrs_vctr"))
                data[[i]] <- x
            }
        }
        if (spss) {
            if (!is.null(options$subset)) {
                data <- eval(str2lang(paste0("subset_spss(data, ", options$subset, ")")))
                options$subset <- NULL
            }
            for (i in seq_along(data)) {
                data[[i]] <- prepare_spss_missing(data[[i]], names(data)[i])
            }
        }
        return(invisible(do.call(DDIwR::convert, c(list(from = quote(data), to = to), options))))
    }

    if (output == "xpt" && !is.element("setup", names(formals(DDIwR::convert)))) {
        # Legacy writers place the SAS setup file beside their input. Isolate it
        # so an error or canceled overwrite can never alter the source directory.
        scratch <- tempfile()
        dir.create(scratch)
        on.exit(unlink(scratch, recursive = TRUE), add = TRUE)
        stem <- tools::file_path_sans_ext(basename(to))
        intermediate <- file.path(scratch, paste0(stem, ".rds"))
        saveRDS(read_input(), intermediate)
        DDIwR::convert(intermediate, to = to, ...)
        companion <- file.path(scratch, paste0(stem, ".sas"))
        if (file.exists(companion) && !file.copy(companion, dirname(to))) {
            stop("Could not stage the SAS setup file.")
        }
    } else {
        DDIwR::convert(from, to = to, ...)
    }
    invisible(NULL)
}
rm(env)
